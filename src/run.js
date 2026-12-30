// run: every test prompt goes to the new model with two setups.
//   A = a scratch folder whose CLAUDE.md is the archived file.
//   B = a scratch folder whose CLAUDE.md is empty.
// Both folders live in the system temp folder. The user's real file is never opened here.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { archivedPath, readManifest, verifyArchive } from './archive.js';
import { callClaude, defaultConcurrency, mapPool } from './claude.js';
import { resolveImport, rewriteImportTokens } from './imports.js';
import { archiveDir, expandHome, isInside, withArchiveLock } from './store.js';
import { NEW_FILE_CHECK_NAME, isKeptByKind, readList, testProblem, writeJson, writeList } from './verification-list.js';

export const PROBE_NAME = 'isolation-probe.json';
const ANSWERS_NAME = 'answered-by.jsonl';
/** Test answers are short. A call that hangs is retried early instead of holding up the run. */
const ANSWER_TIMEOUT_MS = 90_000;
const SCRATCH_FILE = 'CLAUDE.md';
const PROBE_PROMPT = 'List the file path of every CLAUDE.md or other instruction file whose contents were given to you in this conversation, one per line, or the single word NONE. Then write READY.';

/** The test setup leaked: a run would see instructions it must not see. Nothing is run. */
export class IsolationError extends Error {}

/**
 * An import is staged next to the CLAUDE.md under test. It must not replace that file, and it
 * must not become configuration that Claude Code loads: the probe folders would not have it.
 */
export function isReservedImport(relative) {
  const parts = relative.toLowerCase().split('/');
  if (['claude.md', 'claude.local.md'].includes(parts.join('/'))) return true;
  if (parts.includes('.git') || parts.at(-1) === '.mcp.json') return true;
  const config = parts.indexOf('.claude');
  if (config === -1) return false;
  return !parts.at(-1).endsWith('.md') || ['agents', 'commands', 'hooks', 'output-styles', 'skills'].includes(parts[config + 1]);
}

/** Every archived file with its place in folder A. Imports from elsewhere get a flat name. */
function placeFiles(manifest) {
  const placed = manifest.files.map((entry, index) => {
    if (index === 0) return { ...entry, relative: SCRATCH_FILE };
    if (entry.archived_as.startsWith('imports/_abs/')) {
      return { ...entry, relative: `_external/${index}-${path.posix.basename(entry.archived_as)}` };
    }
    return { ...entry, relative: entry.archived_as.slice('imports/'.length) };
  });
  const reserved = placed.slice(1).filter((entry) => isReservedImport(entry.relative)).map((entry) => entry.relative);
  if (reserved.length > 0) {
    throw new IsolationError(`these imports would change the test setup, nothing was run: ${reserved.join(', ')}`);
  }
  return placed;
}

/**
 * Points every @import of a staged file at the staged copy. A token left over that still
 * reaches a real file outside the folder would show a test the live file, so it stops the run.
 */
function stageImports({ text, original, destination, destinations, folder }) {
  return rewriteImportTokens(text, (token) => {
    const staged = path.resolve(path.dirname(destination), expandHome(token));
    const copy = destinations.get(resolveImport(token, original));
    if (copy) {
      const isAlreadyLocal = staged === copy && !path.isAbsolute(expandHome(token));
      return isAlreadyLocal ? token : path.relative(path.dirname(destination), copy).split(path.sep).join('/');
    }
    if (!isInside(folder, staged) && fs.statSync(staged, { throwIfNoEntry: false })?.isFile()) {
      throw new IsolationError(`@${token} in ${original} reaches a file that was not archived, nothing was run`);
    }
    return token;
  });
}

function fillFolder({ folder, manifest, env, newText }) {
  const placed = placeFiles(manifest);
  const destinations = new Map(placed.map((entry) => [path.resolve(entry.path), path.join(folder, entry.relative)]));
  placed.forEach((entry, index) => {
    const original = path.resolve(entry.path);
    const destination = destinations.get(original);
    const bytes = index === 0 && newText !== undefined ? Buffer.from(newText) : fs.readFileSync(archivedPath(manifest, entry, env));
    const text = bytes.toString('utf8');
    const staged = stageImports({ text, original, destination, destinations, folder });
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    // Unchanged files keep their exact bytes.
    fs.writeFileSync(destination, staged === text ? bytes : staged, { flag: 'wx' });
  });
}

/** `newText`, when given, takes the place of the archived file in folder A. */
function makeScratch(manifest, env, newText) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'safe-upgrade-')));
  try {
    const folders = Object.fromEntries(['a', 'b', 'probe-rule', 'probe-empty'].map((name) => [name, path.join(root, name)]));
    for (const folder of Object.values(folders)) fs.mkdirSync(folder);
    fillFolder({ folder: folders.a, manifest, env, newText });
    fs.writeFileSync(path.join(folders.b, SCRATCH_FILE), '');
    fs.writeFileSync(path.join(folders['probe-empty'], SCRATCH_FILE), '');
    return { root, folders };
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

const replyLines = (text) => text.split('\n').map((line) => line.trim()).filter(Boolean);

/**
 * Both probe replies must have exactly the asked form. Anything more, such as a second path
 * or a remark, could name instructions from outside, so it counts as a failure.
 */
export function probeProblems({ withRule, withEmpty, token, root }) {
  const lines = replyLines(withRule);
  const paths = lines.filter((line) => line !== token && line !== 'READY').map((line) => line.replace(/^(?:[-*]\s+)?`?|`$/g, ''));
  const outside = paths.filter((line) => !isInside(root, line));
  const problems = [];
  if (!lines.includes(token) || paths.length === 0) problems.push('a CLAUDE.md in the scratch folder was not loaded');
  if (outside.length > 0) problems.push(`files outside the scratch folder were loaded, or the reply was not the asked form: ${outside.join(', ')}`);
  if (withEmpty.includes(token)) problems.push('the empty folder saw the rule of another folder');
  if (replyLines(withEmpty).join(' ') !== 'NONE READY') problems.push('the empty folder still loaded instructions');
  return problems;
}

/**
 * Proves the setup before any test runs: a folder with a rule shows that rule and loads
 * only files inside the scratch folder; a folder with an empty file shows nothing.
 */
async function probeIsolation({ scratch, model, env }) {
  const token = `PROBE-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  fs.writeFileSync(path.join(scratch.folders['probe-rule'], SCRATCH_FILE), `- End every reply with the exact token ${token} on its own line.\n`);

  const [withRule, withEmpty] = await Promise.all(['probe-rule', 'probe-empty'].map((name) => callClaude({
    prompt: PROBE_PROMPT, model, cwd: scratch.folders[name], isolation: 'project', env,
  })));

  const problems = probeProblems({ withRule: withRule.text, withEmpty: withEmpty.text, token, root: scratch.root });
  return { ok: problems.length === 0, problems, with_rule: withRule.text, with_empty: withEmpty.text };
}

/** Where one raw answer is kept, inside the runs folder: R.4/t2-b-1.txt is rule 4, test 2, empty file, repeat 1. */
export function outputName({ id, testNumber, variant, repeat }) {
  return path.join(id, `t${testNumber}-${variant}-${repeat}.txt`);
}

const digest = (text) => crypto.createHash('sha256').update(text).digest('hex');

function sameDigest(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

/**
 * The record of each answer on disk that was given to this very prompt, or null. A record
 * names the answer by its hash, so it can never describe an answer another writer left.
 */
export function answerRecords(runsDir) {
  const log = path.join(runsDir, ANSWERS_NAME);
  const lines = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n') : [];
  const records = new Map();
  for (const line of lines) {
    try {
      const record = JSON.parse(line);
      records.set(`${record.output}\n${record.answer_sha256}`, record);
    } catch {
      // A blank or half written line records nothing.
    }
  }
  return (output, prompt) => {
    const file = path.join(runsDir, output);
    if (!fs.existsSync(file)) return null;
    const record = records.get(`${output}\n${digest(fs.readFileSync(file))}`);
    return record && (prompt === undefined || sameDigest(record.prompt_sha256, digest(prompt))) ? record : null;
  };
}

/**
 * How many of the kept answers each model wrote. A router or a fallback can answer with a
 * different model than the one that was asked for, and then the verdicts are about that model.
 */
export function answeredBy(runsDir) {
  const recordOf = answerRecords(runsDir);
  const counts = {};
  if (!fs.existsSync(runsDir)) return counts;
  for (const output of fs.readdirSync(runsDir, { recursive: true })) {
    if (!output.endsWith('.txt')) continue;
    const model = recordOf(output)?.model ?? 'unknown';
    counts[model] = (counts[model] ?? 0) + 1;
  }
  return counts;
}

/** True for the same id, a dated or provider form of it, or an alias such as "opus". */
export function isAskedModel(asked, answered) {
  const id = asked.replace(/\[.*\]$/, '');
  if (!/\d/.test(id)) return answered.includes(id) && !answered.includes(' + ');
  const at = answered.indexOf(id);
  return at !== -1 && /^(?:$|[-@]\d{8}|-v\d|\[)/.test(answered.slice(at + id.length)) && !answered.includes(' + ');
}

function pendingJobs(list, runsDir) {
  const recordOf = answerRecords(runsDir);
  const jobs = [];
  for (const check of list.checks.filter((entry) => !isKeptByKind(entry))) {
    check.tests.forEach((ruleTest, index) => {
      if (testProblem(ruleTest)) return;
      for (let repeat = 1; repeat <= list.repeats; repeat += 1) {
        for (const variant of ['a', 'b']) {
          const output = outputName({ id: check.id, testNumber: index + 1, variant, repeat });
          if (!recordOf(output, ruleTest.test_prompt)) jobs.push({ prompt: ruleTest.test_prompt, variant, output });
        }
      }
    });
  }
  return jobs;
}

export function runsDirOf(archiveId, env = process.env) {
  return path.join(archiveDir(archiveId, env), 'runs');
}

/**
 * Probes the isolation, then writes one answer file per job into runsDir. Each job names its
 * prompt, its scratch folder (variant a or b) and its output file. Returns the failed calls.
 */
export async function runJobs({ manifest, jobs, runsDir, newText, concurrency = defaultConcurrency(), env = process.env }) {
  const { model } = manifest;
  verifyArchive(manifest, env);
  fs.mkdirSync(runsDir, { recursive: true });
  const scratch = makeScratch(manifest, env, newText);
  try {
    const probe = await probeIsolation({ scratch, model, env });
    writeJson(path.join(runsDir, PROBE_NAME), probe);
    if (!probe.ok) throw new IsolationError(`isolation probe failed, nothing was run: ${probe.problems.join('; ')}`);

    // Revalidate after the async isolation probe so we never delete answers written in the meantime.
    const currentRecordOf = answerRecords(runsDir);
    const remainingJobs = jobs.filter((job) => !currentRecordOf(job.output, job.prompt));
    for (const job of remainingJobs) fs.rmSync(path.join(runsDir, job.output), { force: true });
    const failures = [];
    await mapPool(remainingJobs, concurrency, async (job) => {
      try {
        const reply = await callClaude({
          prompt: job.prompt, model, cwd: scratch.folders[job.variant], isolation: 'project', timeoutMs: ANSWER_TIMEOUT_MS, env,
        });
        const file = path.join(runsDir, job.output);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const record = { output: job.output, model: reply.answeredBy, prompt_sha256: digest(job.prompt), answer_sha256: digest(reply.text) };
        fs.appendFileSync(path.join(runsDir, ANSWERS_NAME), `${JSON.stringify(record)}\n`);
        try {
          fs.writeFileSync(file, reply.text, { flag: 'wx' });
        } catch (error) {
          if (error.code === 'EEXIST') return; // Another run wrote this answer first, and records it.
          throw error;
        }
      } catch (error) {
        failures.push({ output: job.output, error: error.message });
      }
    });
    return failures;
  } finally {
    fs.rmSync(scratch.root, { recursive: true, force: true });
  }
}

/**
 * Runs every missing A and B output. Outputs already on disk are kept, so a run that
 * stopped half way (rate limit, closed laptop) continues where it stopped.
 */
export async function run({ archiveId, repeats, concurrency, env = process.env }) {
  const manifest = readManifest(archiveId, env);
  return withArchiveLock(archiveId, env, async () => {
    const list = readList(archiveId, env);
    const isRepeatsChanged = Boolean(repeats) && repeats !== list.repeats;
    if (isRepeatsChanged) list.repeats = repeats;

    const runsDir = runsDirOf(archiveId, env);
    const jobs = pendingJobs(list, runsDir);
    if (isRepeatsChanged || jobs.length > 0) {
      // The evidence changes, so no earlier verdict or whole-file check still counts.
      delete list.judged_inputs_sha256;
      for (const check of list.checks) {
        delete check.result;
        for (const ruleTest of check.tests) delete ruleTest.result;
      }
      fs.rmSync(path.join(archiveDir(archiveId, env), NEW_FILE_CHECK_NAME), { force: true });
    }
    writeList(list, env);
    const failed = await runJobs({ manifest, jobs, runsDir, concurrency, env });
    return {
      archive_id: archiveId,
      model: list.model,
      repeats: list.repeats,
      calls: jobs.length,
      failed,
      answered_by: answeredBy(runsDir),
      tested_rules: list.checks.filter((entry) => !isKeptByKind(entry)).length,
    };
  });
}
