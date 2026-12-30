// Reading, checking and writing verification-list.json (see schema/verification-list.schema.json).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readManifest } from './archive.js';
import { splitLines } from './lines.js';
import { UsageError, archiveDir } from './store.js';

export const LIST_NAME = 'verification-list.json';
/** Written once judge has finished, apart from the list it judged. */
export const JUDGED_NAME = 'judged.json';
export const NEW_FILE_CHECK_NAME = 'new-file-check.json';
/** Version 1 had one test per rule. Its verdicts are not comparable, so it is not read. */
export const LIST_VERSION = 2;
/** A rule is dropped only when the new model passes this many different tests without it. */
export const TESTS_PER_RULE = 2;
export const KINDS = ['behavior', 'format', 'language', 'tool_use', 'path_or_fact', 'safety', 'not_testable'];
/**
 * A model cannot know your paths, a missed safety rule costs too much to test away, and one
 * text answer cannot show how a model behaves in a long task.
 */
export const KEPT_BY_KIND = ['path_or_fact', 'safety', 'not_testable'];
export const CHECK_TYPES = ['regex', 'not_regex', 'contains', 'not_contains', 'file_exists', 'llm_judge'];
const PATTERN_TYPES = ['regex', 'not_regex', 'contains', 'not_contains'];
const ID_PATTERN = /^R\.[0-9]+$/;
const SOURCE_PATTERN = /^(.+):([0-9]+)(?:-([0-9]+))?$/;

export function isKeptByKind(check) {
  return KEPT_BY_KIND.includes(check.kind);
}

/** "CLAUDE.md:12-14" -> { file: 'CLAUDE.md', start: 12, end: 14 }. A single line has start = end. */
export function parseSource(source) {
  const match = SOURCE_PATTERN.exec(source);
  if (!match) throw new UsageError(`bad source: ${source}`);
  const start = Number(match[2]);
  return { file: match[1], start, end: match[3] ? Number(match[3]) : start };
}

export function formatSource(file, start, end) {
  return end > start ? `${file}:${start}-${end}` : `${file}:${start}`;
}

/** Why a test cannot be run as written, or null when it can. */
export function testProblem(ruleTest) {
  if (!ruleTest.test_prompt?.trim()) return 'test_prompt is missing';
  const spec = ruleTest.check ?? {};
  if (!CHECK_TYPES.includes(spec.type)) return `unknown check type ${spec.type}`;
  if (PATTERN_TYPES.includes(spec.type) && !spec.pattern) return `${spec.type} needs a pattern`;
  if (spec.type === 'regex' || spec.type === 'not_regex') {
    try {
      new RegExp(spec.pattern, 'u');
    } catch (error) {
      return `pattern does not compile: ${error.message}`;
    }
  }
  if (spec.type === 'llm_judge' && !spec.judge_question) return 'llm_judge needs a judge_question';
  if (spec.type === 'file_exists') return 'file_exists is not supported: test runs have no tools';
  return null;
}

/** Structural errors of a whole list. An empty array means the list is usable. */
export function listErrors(list) {
  const errors = [];
  if (list.version !== LIST_VERSION) errors.push(`version must be ${LIST_VERSION}; save a new archive and run again`);
  for (const field of ['archive_id', 'target', 'model']) {
    if (typeof list[field] !== 'string' || !list[field]) errors.push(`${field} is missing`);
  }
  if (!Number.isInteger(list.repeats) || list.repeats < 1) errors.push('repeats must be an integer of at least 1');
  if (!Array.isArray(list.checks) || list.checks.length === 0) errors.push('checks must be a non-empty array');
  const seen = new Set();
  for (const check of list.checks ?? []) {
    if (!ID_PATTERN.test(check.id ?? '')) errors.push(`bad id: ${check.id}`);
    if (seen.has(check.id)) errors.push(`id used twice: ${check.id}`);
    seen.add(check.id);
    if (!SOURCE_PATTERN.test(check.source ?? '')) errors.push(`${check.id}: bad source`);
    if (typeof check.rule !== 'string' || !check.rule) errors.push(`${check.id}: rule is missing`);
    if (check.kind !== undefined && !KINDS.includes(check.kind)) errors.push(`${check.id}: unknown kind ${check.kind}`);
    if (!Array.isArray(check.tests)) errors.push(`${check.id}: tests must be an array`);
    for (const ruleTest of Array.isArray(check.tests) ? check.tests : []) {
      if (!CHECK_TYPES.includes(ruleTest.check?.type)) errors.push(`${check.id}: unknown check type`);
    }
  }
  return errors;
}

/**
 * Each rule must still be the lines it names in the archived file, and share no line with
 * another rule. An edited range could otherwise take a protected neighbour with it.
 */
export function sourceErrors(list, fileName, text) {
  const lines = splitLines(text);
  const taken = new Set();
  const errors = [];
  for (const check of list.checks) {
    const { file, start, end } = parseSource(check.source);
    if (file !== fileName || start < 1 || end < start || end > lines.length) {
      errors.push(`${check.id}: ${check.source} is not a range of ${fileName}`);
      continue;
    }
    if (lines.slice(start - 1, end).join('\n') !== check.rule) errors.push(`${check.id}: rule does not match ${check.source}`);
    for (let line = start; line <= end; line += 1) {
      if (taken.has(line)) errors.push(`${check.id}: line ${line} is in two rules`);
      taken.add(line);
    }
  }
  return errors;
}

export function listPath(archiveId, env = process.env) {
  return path.join(archiveDir(archiveId, env), LIST_NAME);
}

export function readList(archiveId, env = process.env) {
  const file = listPath(archiveId, env);
  if (!fs.existsSync(file)) throw new UsageError(`${archiveId} has no ${LIST_NAME}; run extract first`);
  const list = JSON.parse(fs.readFileSync(file, 'utf8'));
  const errors = listErrors(list);
  // Its id decides which answers are read and which list is written, so it must be this one.
  if (errors.length === 0 && list.archive_id !== archiveId) errors.push(`it belongs to archive ${list.archive_id}, not ${archiveId}`);
  // The manifest says which model was asked for. A changed id would accept another model's answers.
  if (errors.length === 0 && list.model !== readManifest(archiveId, env).model) errors.push(`model ${list.model} is not the model of the archive`);
  if (errors.length > 0) throw new UsageError(`${LIST_NAME} is not valid: ${errors.join('; ')}`);
  return list;
}

/** Changes with anything a whole-file check rests on: model, repeats, tests and verdicts. */
export function inputsHash({ model, repeats, checks }) {
  return crypto.createHash('sha256').update(JSON.stringify({ model, repeats, checks })).digest('hex');
}

/** Writes a derived JSON file in one step, so a crash cannot leave half a file. */
export function writeJson(file, value) {
  const temporary = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(temporary, file);
}

export function writeList(list, env = process.env) {
  const errors = listErrors(list);
  if (errors.length > 0) throw new UsageError(`refusing to write an invalid ${LIST_NAME}: ${errors.join('; ')}`);
  writeJson(listPath(list.archive_id, env), list);
}
