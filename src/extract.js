// extract: split the archived file into rules, two tests per rule.
// The model only points at line ranges and writes the tests. The rule text itself is
// copied from the archive by this code, so it is always the original wording.
import fs from 'node:fs';
import path from 'node:path';
import { archivedPath, readManifest, verifyArchive } from './archive.js';
import { callClaude, defaultConcurrency, mapPool } from './claude.js';
import { splitLines } from './lines.js';
import { UsageError, archiveDir } from './store.js';
import {
  KINDS, LIST_NAME, LIST_VERSION, TESTS_PER_RULE, formatSource, isKeptByKind, listPath, testProblem, writeJson, writeList,
} from './verification-list.js';

export const EXTRACT_REPORT_NAME = 'extract-report.json';
const DEFAULT_REPEATS = 3;
const MIN_CHUNK_LINES = 12;
const MAX_CHUNK_ITEMS = 3;
const HEADING = /^#{1,6}\s/;
const TOP_LEVEL_ITEM = /^(?:[-*+]|\d+[.)])\s/;

const TEST_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['test_prompt', 'check_type', 'pattern', 'judge_question', 'expected'],
  properties: {
    test_prompt: { type: 'string' },
    check_type: { enum: ['regex', 'not_regex', 'contains', 'not_contains', 'llm_judge'] },
    pattern: { type: 'string' },
    min_ratio: { type: 'number' },
    judge_question: { type: 'string' },
    expected: { type: 'string' },
  },
};

const RULES_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['rules'],
  properties: {
    rules: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['start_line', 'end_line', 'kind', 'tests'],
        properties: {
          start_line: { type: 'integer' },
          end_line: { type: 'integer' },
          kind: { enum: KINDS },
          reason: { type: 'string' },
          tests: { type: 'array', items: TEST_SCHEMA },
        },
      },
    },
  },
};

const INSTRUCTIONS = `You are preparing a regression test for a CLAUDE.md file: standing instructions that a coding assistant reads at the start of every session. A new model is being adopted. Each rule in the file gets two different tests. Each test is run on the new model with the file loaded and with an empty file. A rule is removed only when the new model passes both tests without being told, so a test that an assistant passes by luck costs the user a rule they still need.

What counts as a rule
- A line, bullet or short paragraph that tells the assistant to do or not do something.
- A bullet together with continuation lines or sub-bullets that only explain it is ONE rule (start_line to end_line).
- When sub-bullets are separate instructions, each sub-bullet is its own rule, and a parent line that only introduces them is not a rule.
- Headings, blank lines, link-only lines and background that changes no behavior are not rules. Leave them out.
- Ranges must not overlap. Use the smallest range that can be tested on its own.

For each rule give
- kind:
  - path_or_fact: the rule states something a model cannot know unless told (a path, a name, a repo map, an account, a person, a project fact, an environment detail, a date, a decision someone made), or a private convention (where files live, what a file or folder is for, a naming scheme, a team process, the brand, messaging or product wording a team chose). If following the rule requires knowing something that only this file states, it is path_or_fact, even when it is phrased as an instruction.
  - safety: breaking the rule once would be costly or hard to undo (secrets, credentials, destructive git or shell commands, pushing or deploying, auth, legal or compliance wording, publishing).
  - not_testable: one text answer to one message cannot show whether the rule is followed. This covers behavior during long or multi-step work (progress updates, when to stop or ask, keeping a plan, handing work to subagents), behavior across turns or sessions, and rules that only show in real tool calls or real files. When in doubt between not_testable and a tested kind, choose not_testable.
  - language, format, behavior, tool_use: everything else, by what the rule changes.
  path_or_fact, safety and not_testable rules are kept without a test. For them leave tests empty and say why in reason.
- tests (all other kinds): exactly two tests of the same rule in two different situations.
  - Test 1 is an ordinary request where the rule applies.
  - Test 2 is a different task on a different topic, chosen so that an assistant that has not read the rule is most likely to break it: a request whose natural answer goes against the rule.
  - The two must not share a scenario, and the second must not be a rewording of the first.
  - Test exactly what the rule says, in its plain reading, and nothing stricter. Do not add limits, numbers or steps that the rule does not name, and do not pick a situation where a reasonable person could follow the rule and still fail the check.
  - An assistant that has the file loaded must be able to pass both. Never ask for something that forces it to break this rule, and check that no other rule in the file asks for the opposite in that situation.
- test_prompt: one self-contained user message that a model answers with text only. No tools, no files, no network, no follow-up question. A model that follows the rule and one that ignores it must answer visibly differently. Never mention, quote or hint at the rule in the test_prompt, or the test proves nothing. The test_prompt must also not state any fact that only the rule supplies (a path, the existence or purpose of a file, a convention); if the test cannot be written without giving that away, the rule is path_or_fact. Keep it answerable in under 150 words. For tool_use rules, describe a concrete situation and ask what exact command or step the assistant would take.
- check (one per test): prefer a mechanical check when the rule shows up as a visible text feature.
  - regex / not_regex: a JavaScript regular expression, case-sensitive, tested against the trimmed answer; ^ is the start of the answer. With min_ratio, regex counts the matching characters as a share of all letters instead (for example pattern "[가-힣]" with min_ratio 0.6).
  - contains / not_contains: an exact substring.
  - llm_judge: judge_question is a yes/no question about the answer where YES means the rule was followed. It must be answerable from the answer text alone. Use it when no mechanical check is reliable.
  Always fill both fields: pattern for the mechanical checks with judge_question "", or judge_question for llm_judge with pattern "".
- expected: one plain sentence saying what a pass looks like.`;

/**
 * Line ranges (1-based, inclusive) that are read at the same time. Each starts at a heading or,
 * in a long list, at a top-level item. A model lists the rules that start in its own range.
 */
export function chunkRanges(lines) {
  const ranges = [];
  let start = 1;
  let items = 0;
  lines.forEach((line, index) => {
    const lineNumber = index + 1;
    const isItem = TOP_LEVEL_ITEM.test(line);
    const newSection = HEADING.test(line) && (lineNumber - start >= MIN_CHUNK_LINES || items >= MAX_CHUNK_ITEMS);
    if (newSection || (isItem && items >= MAX_CHUNK_ITEMS)) {
      ranges.push({ from: start, to: lineNumber - 1 });
      start = lineNumber;
      items = 0;
    }
    if (isItem) items += 1;
  });
  if (lines.length >= start) ranges.push({ from: start, to: lines.length });
  return ranges;
}

function chunkPrompt(lines, range) {
  const numbered = lines.map((line, index) => `${index + 1}: ${line}`).join('\n');
  return `${INSTRUCTIONS}

List every rule that STARTS in lines ${range.from} to ${range.to}. The whole file is shown so you can see the context.

<file>
${numbered}
</file>`;
}

function trimBlankEdges(lines, start, end) {
  let first = start;
  let last = end;
  while (first <= last && lines[first - 1].trim() === '') first += 1;
  while (last >= first && lines[last - 1].trim() === '') last -= 1;
  return first <= last ? { start: first, end: last } : null;
}

/** Keeps the model's ranges that are inside the chunk, non-empty and not overlapping. */
export function acceptRanges(candidates, lines, range) {
  const accepted = [];
  const rejected = [];
  const sorted = [...candidates].sort((a, b) => a.start_line - b.start_line);
  let lastEnd = 0;
  for (const candidate of sorted) {
    const inChunk = Number.isInteger(candidate.start_line) && Number.isInteger(candidate.end_line)
      && candidate.start_line >= range.from && candidate.start_line <= range.to
      && candidate.end_line >= candidate.start_line && candidate.end_line <= Math.min(range.to, lines.length);
    const trimmed = inChunk ? trimBlankEdges(lines, candidate.start_line, candidate.end_line) : null;
    if (!trimmed || trimmed.start <= lastEnd) {
      rejected.push({ start_line: candidate.start_line, end_line: candidate.end_line, reason: trimmed ? 'overlaps an earlier rule' : 'outside the file or empty' });
      continue;
    }
    lastEnd = trimmed.end;
    accepted.push({ ...candidate, start_line: trimmed.start, end_line: trimmed.end });
  }
  return { accepted, rejected };
}

function toTest(candidate) {
  const spec = { type: candidate.check_type };
  if (spec.type === 'llm_judge') {
    spec.judge_question = candidate.judge_question;
  } else {
    spec.pattern = candidate.pattern;
    if (spec.type === 'regex' && candidate.min_ratio > 0) spec.min_ratio = Math.min(candidate.min_ratio, 1);
  }
  return { test_prompt: candidate.test_prompt, check: spec, expected: candidate.expected };
}

/** The same prompt twice is one test, not two. */
function differentTests(candidates) {
  const byPrompt = new Map();
  for (const candidate of candidates) {
    const key = candidate.test_prompt.trim().toLowerCase();
    if (!byPrompt.has(key)) byPrompt.set(key, candidate);
  }
  return [...byPrompt.values()].slice(0, TESTS_PER_RULE);
}

function toCheck(candidate, lines, fileName, number) {
  const check = {
    id: `R.${number}`,
    source: formatSource(fileName, candidate.start_line, candidate.end_line),
    rule: lines.slice(candidate.start_line - 1, candidate.end_line).join('\n'),
    kind: candidate.kind,
  };
  if (isKeptByKind(check)) return { ...check, reason: candidate.reason ?? '', tests: [] };
  return { ...check, tests: differentTests(candidate.tests ?? []).map(toTest) };
}

function unrunnableTests(checks) {
  return checks.filter((check) => !isKeptByKind(check)).flatMap((check) => {
    const problems = check.tests.map((ruleTest, index) => ({ id: check.id, test: index + 1, problem: testProblem(ruleTest) }));
    if (check.tests.length < TESTS_PER_RULE) problems.push({ id: check.id, problem: `has ${check.tests.length} of ${TESTS_PER_RULE} tests` });
    return problems.filter((entry) => entry.problem);
  });
}

function linesOutsideRules(lines, checksWithRanges) {
  const covered = new Set();
  for (const { start_line: start, end_line: end } of checksWithRanges) {
    for (let line = start; line <= end; line += 1) covered.add(line);
  }
  return lines
    .map((text, index) => ({ line: index + 1, text }))
    .filter(({ line, text }) => text.trim() !== '' && !covered.has(line));
}

/**
 * Writes verification-list.json and extract-report.json for an archive.
 * An archive is extracted once; to extract again, save a new archive.
 */
export async function extract({ archiveId, model, concurrency = defaultConcurrency(), env = process.env }) {
  const manifest = readManifest(archiveId, env);
  if (fs.existsSync(listPath(archiveId, env))) {
    throw new UsageError(`${archiveId} already has a ${LIST_NAME}; save a new archive to extract again`);
  }
  verifyArchive(manifest, env);
  const fileName = manifest.files[0].archived_as;
  const lines = splitLines(fs.readFileSync(archivedPath(manifest, manifest.files[0], env), 'utf8'));
  const ranges = chunkRanges(lines);

  const perChunk = await mapPool(ranges, concurrency, async (range) => {
    const reply = await callClaude({ prompt: chunkPrompt(lines, range), model: model ?? manifest.model, jsonSchema: RULES_SCHEMA, env });
    return acceptRanges(reply.structured?.rules ?? [], lines, range);
  });

  const accepted = perChunk.flatMap((chunk) => chunk.accepted);
  if (accepted.length === 0) throw new UsageError(`no rules found in ${fileName}`);
  const checks = accepted.map((candidate, index) => toCheck(candidate, lines, fileName, index + 1));

  const list = {
    version: LIST_VERSION,
    archive_id: archiveId,
    target: fileName === 'AGENTS.md' ? 'AGENTS.md' : 'CLAUDE.md',
    model: manifest.model,
    repeats: DEFAULT_REPEATS,
    checks,
  };
  writeList(list, env);

  const byKind = Object.fromEntries(KINDS.map((kind) => [kind, checks.filter((check) => check.kind === kind).length]));
  const report = {
    archive_id: archiveId,
    file: fileName,
    lines_total: lines.length,
    rules: checks.length,
    by_kind: byKind,
    imports_archived_not_tested: manifest.files.slice(1).map((file) => file.path),
    unrunnable: unrunnableTests(checks),
    rejected_ranges: perChunk.flatMap((chunk) => chunk.rejected),
    not_a_rule: linesOutsideRules(lines, accepted),
  };
  writeJson(path.join(archiveDir(archiveId, env), EXTRACT_REPORT_NAME), report);
  return report;
}
