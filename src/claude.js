// The one place that starts `claude`. Every call is headless, has no tools and no MCP
// servers, so a model under test can read and write nothing on this machine.
import { spawn } from 'node:child_process';
import os from 'node:os';

const CALL_TIMEOUT_MS = 180_000;
const RETRY_DELAYS_MS = [2_000, 8_000];
const MAX_CONCURRENCY = 16;
const MIN_CONCURRENCY = 4;
/** One `claude` process peaks near 0.4 GB. This leaves about half of the memory to everything else. */
const MEMORY_PER_CALL_BYTES = 0.75 * 1024 ** 3;

/** Model calls at once when the user gives no --concurrency: 16, or fewer on a machine with less than 12 GB. */
export function defaultConcurrency(totalMemoryBytes = os.totalmem()) {
  return Math.max(MIN_CONCURRENCY, Math.min(MAX_CONCURRENCY, Math.floor(totalMemoryBytes / MEMORY_PER_CALL_BYTES)));
}

/**
 * How much of the user's setup a call may see.
 * project: only the CLAUDE.md in the working folder (the user-level file is not loaded).
 * none: no CLAUDE.md, skills, plugins or hooks at all.
 */
const ISOLATION_FLAGS = {
  project: ['--setting-sources', 'project'],
  none: ['--safe-mode'],
};

export class ClaudeCallError extends Error {}

/** The result and the models that wrote the answer, from the CLI's JSON (a list of messages, or only the result). */
export function readReply(stdout) {
  const parsed = JSON.parse(stdout);
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  const result = messages.findLast((message) => message.type === 'result');
  if (!result) throw new SyntaxError('no result message');
  const models = messages.filter((message) => message.type === 'assistant').map((message) => message.message?.model);
  return { result, answeredBy: [...new Set(models.filter(Boolean))].sort().join(' + ') || 'unknown' };
}

function claudeBinary(env) {
  return env.SAFE_UPGRADE_CLAUDE_BIN || 'claude';
}

function callOnce({ prompt, model, cwd, isolation, jsonSchema, timeoutMs, env }) {
  const args = [
    '-p',
    '--model', model,
    '--output-format', 'json',
    '--verbose', // the reply then holds every message, and each message names the model that wrote it
    '--no-session-persistence',
    '--strict-mcp-config',
    ...ISOLATION_FLAGS[isolation],
    ...(jsonSchema ? ['--json-schema', JSON.stringify(jsonSchema)] : []),
    '--tools', '',
  ];
  return new Promise((resolve, reject) => {
    // A script named in SAFE_UPGRADE_CLAUDE_BIN runs through Node, with or without the executable bit.
    const binary = claudeBinary(env);
    const [command, commandArgs] = /\.[cm]?js$/.test(binary) ? [process.execPath, [binary, ...args]] : [binary, args];
    const child = spawn(command, commandArgs, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new ClaudeCallError(`could not start claude: ${error.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      let reply;
      let answeredBy;
      try {
        ({ result: reply, answeredBy } = readReply(stdout));
      } catch {
        reject(new ClaudeCallError(`claude exited ${code} without JSON: ${(stderr || stdout).slice(0, 300)}`));
        return;
      }
      if (code !== 0 || reply.is_error) {
        reject(new ClaudeCallError(`claude call failed (${reply.subtype ?? code}): ${String(reply.result ?? stderr).slice(0, 300)}`));
        return;
      }
      // An empty answer would pass every "does not contain" check.
      if (!jsonSchema && !String(reply.result ?? '').trim()) {
        reject(new ClaudeCallError('claude gave an empty answer'));
        return;
      }
      resolve({ text: String(reply.result ?? ''), structured: reply.structured_output ?? null, answeredBy });
    });
    child.stdin.end(prompt);
  });
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** One headless model call, retried twice on failure. */
export async function callClaude(options) {
  const request = { env: process.env, isolation: 'none', timeoutMs: CALL_TIMEOUT_MS, ...options };
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await callOnce(request);
    } catch (error) {
      if (attempt >= RETRY_DELAYS_MS.length) throw error;
      await sleep(RETRY_DELAYS_MS[attempt]);
    }
  }
}

/** Runs `worker` over `items`, at most `concurrency` at a time, keeping the order of results. */
export async function mapPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function drain() {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, drain));
  return results;
}
