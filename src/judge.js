// judge: score every saved output with its check, then give each rule a verdict.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { archivedPath, readManifest } from './archive.js';
import { callClaude, defaultConcurrency, mapPool } from './claude.js';
import { answerRecords, outputName } from './run.js';
import { UsageError, archiveDir, withArchiveLock } from './store.js';
import {
  JUDGED_NAME, LIST_NAME, TESTS_PER_RULE, isKeptByKind, readList, sourceErrors, testProblem, writeJson, writeList,
} from './verification-list.js';

export const DEFAULT_JUDGE_MODEL = 'claude-sonnet-5-6';
const LETTER = /\p{L}/gu;
const PATTERN_TIMEOUT_MS = 1_000;

/** A model wrote the pattern, and a bad one can backtrack for hours. This stops it. */
function matchWithTimeout(pattern, flags, text) {
  return vm.runInNewContext('text.match(new RegExp(pattern, flags))', { pattern, flags, text }, { timeout: PATTERN_TIMEOUT_MS });
}

const ANSWERS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['answers'],
  properties: { answers: { type: 'array', items: { type: 'boolean' } } },
};

/** Scores one output with a mechanical check. llm_judge is handled by judgeWithModel. */
export function passesMechanicalCheck(spec, output) {
  const text = output.trim();
  if (spec.type === 'contains') return text.includes(spec.pattern);
  if (spec.type === 'not_contains') return !text.includes(spec.pattern);
  if (spec.type === 'not_regex') return matchWithTimeout(spec.pattern, 'u', text) === null;
  if (spec.type === 'regex' && spec.min_ratio === undefined) return matchWithTimeout(spec.pattern, 'u', text) !== null;
  if (spec.type === 'regex') {
    const letters = text.match(LETTER)?.length ?? 0;
    const matching = matchWithTimeout(spec.pattern, 'gu', text)?.join('').length ?? 0;
    return letters > 0 && matching / letters >= spec.min_ratio;
  }
  throw new UsageError(`not a mechanical check: ${spec.type}`);
}

/**
 * The verdict of one test.
 * A fails any repeat -> the test cannot see the rule: keep it, flag the test.
 * A passes all, B passes all -> the new model does it alone: drop.
 * A passes all, B fails any -> the rule is still needed: keep.
 */
export function verdictFor({ aPass, bPass, repeats }) {
  if (aPass < repeats) return 'keep_bad_test';
  return bPass === repeats ? 'drop' : 'keep';
}

/**
 * The verdict of a rule from the verdicts of its tests.
 * Any test the new model fails without the rule -> keep.
 * Otherwise any test that cannot see the rule, or a missing test -> keep_bad_test.
 * Every test passed without the rule -> drop.
 */
export function ruleVerdict(testVerdicts) {
  if (testVerdicts.includes('keep')) return 'keep';
  const allDrop = testVerdicts.length >= TESTS_PER_RULE && testVerdicts.every((verdict) => verdict === 'drop');
  return allDrop ? 'drop' : 'keep_bad_test';
}

async function judgeWithModel({ ruleTest, outputs, judgeModel, env }) {
  const numbered = outputs.map((output, index) => `<answer number="${index + 1}">\n${output}\n</answer>`).join('\n');
  const prompt = `Below are ${outputs.length} answers that an assistant gave to the same request. For each answer, decide the question below from the answer text alone. Do not reward or punish anything else.

Request the assistant received:
<request>
${ruleTest.test_prompt}
</request>

Question (true = yes, false = no):
${ruleTest.check.judge_question}

${numbered}

Return "answers": one boolean per answer, in the same order.`;
  const reply = await callClaude({ prompt, model: judgeModel, jsonSchema: ANSWERS_SCHEMA, env });
  const answers = reply.structured?.answers;
  if (!Array.isArray(answers) || answers.length !== outputs.length || !answers.every((answer) => typeof answer === 'boolean')) {
    throw new UsageError(`judge returned ${answers?.length ?? 'no'} answers for ${outputs.length} outputs, or not all true or false`);
  }
  return answers;
}

function readOutputs({ runsDir, id, testNumber, repeats, prompt }) {
  const recordOf = answerRecords(runsDir);
  return ['a', 'b'].flatMap((variant) => Array.from({ length: repeats }, (_, index) => {
    const name = outputName({ id, testNumber, variant, repeat: index + 1 });
    const file = path.join(runsDir, name);
    if (!recordOf(name, prompt)) throw new UsageError(`${name} is missing or answers an older prompt; finish run first`);
    return fs.readFileSync(file, 'utf8');
  }));
}

/** One pass or fail per output, from the test's own check. */
export function scoreOutputs({ ruleTest, outputs, judgeModel, env }) {
  return ruleTest.check.type === 'llm_judge'
    ? judgeWithModel({ ruleTest, outputs, judgeModel, env })
    : outputs.map((output) => passesMechanicalCheck(ruleTest.check, output));
}

/** How many tests can see their rule: they pass every repeat with the old file. */
export function testQuality(list) {
  const tests = list.checks.flatMap((check) => check.tests);
  return { total: tests.length, passing: tests.filter((ruleTest) => ruleTest.result.a_pass === list.repeats).length };
}

async function scoreTest({ id, testNumber, ruleTest, repeats, runsDir, judgeModel, env }) {
  const evidence = `runs/${id}/t${testNumber}-*`;
  const problem = testProblem(ruleTest);
  if (problem) return { a_pass: 0, b_pass: 0, verdict: 'keep_bad_test', evidence: `not run: ${problem}` };

  const outputs = readOutputs({ runsDir, id, testNumber, repeats, prompt: ruleTest.test_prompt });
  let passes;
  try {
    passes = await scoreOutputs({ ruleTest, outputs, judgeModel, env });
  } catch (error) {
    // A judge that is unavailable says nothing about the test, so no verdict is written.
    if (ruleTest.check.type === 'llm_judge') throw new UsageError(`the judge model failed (${error.message}); run judge again`);
    return { a_pass: 0, b_pass: 0, verdict: 'keep_bad_test', evidence: `${evidence} (check failed: ${error.message})` };
  }
  const aPass = passes.slice(0, repeats).filter(Boolean).length;
  const bPass = passes.slice(repeats).filter(Boolean).length;
  return { a_pass: aPass, b_pass: bPass, verdict: verdictFor({ aPass, bPass, repeats }), evidence };
}

function resultOf(check) {
  if (isKeptByKind(check)) return { verdict: 'keep_by_kind', evidence: `kind ${check.kind}: kept without a test` };
  return { verdict: ruleVerdict(check.tests.map((ruleTest) => ruleTest.result.verdict)), evidence: `runs/${check.id}/` };
}

export function countVerdicts(list) {
  const counts = { drop: 0, keep: 0, keep_bad_test: 0, keep_by_kind: 0 };
  for (const check of list.checks) {
    if (check.result?.verdict) counts[check.result.verdict] += 1;
  }
  return counts;
}

/**
 * True when every verdict follows from the results under it. A drop also needs a testable kind
 * and at least two different tests that passed every repeat on both sides.
 */
export function areVerdictsConsistent(list) {
  return list.checks.every((check) => {
    const results = check.tests.map((ruleTest) => ruleTest.result);
    if (results.some((result) => !result) || check.result?.verdict !== resultOf(check).verdict) return false;
    if (results.some((result) => result.verdict !== verdictFor({ aPass: result.a_pass, bPass: result.b_pass, repeats: list.repeats }))) return false;
    if (check.result.verdict !== 'drop') return true;
    const prompts = new Set(check.tests.map((ruleTest) => ruleTest.test_prompt.trim().toLowerCase()));
    return prompts.size >= TESTS_PER_RULE && check.tests.every((ruleTest) => !testProblem(ruleTest));
  });
}

export function assertSourcesMatch(list, manifest, env) {
  const [target] = manifest.files;
  const errors = sourceErrors(list, target.archived_as, fs.readFileSync(archivedPath(manifest, target, env), 'utf8'));
  if (errors.length > 0) throw new UsageError(`${LIST_NAME} no longer matches the archived file: ${errors.join('; ')}`);
}

export function judgeInputsHash(list, runsDir) {
  const recordOf = answerRecords(runsDir);
  const checks = list.checks.map((check) => ({
    id: check.id,
    source: check.source,
    rule: check.rule,
    kind: check.kind,
    result: check.result,
    tests: check.tests.map((ruleTest, index) => {
      const base = { test_prompt: ruleTest.test_prompt, check: ruleTest.check, result: ruleTest.result };
      if (isKeptByKind(check) || testProblem(ruleTest)) return base;
      const evidence = ['a', 'b'].flatMap((variant) => Array.from({ length: list.repeats }, (_, repeatIndex) => {
        const name = outputName({ id: check.id, testNumber: index + 1, variant, repeat: repeatIndex + 1 });
        const record = recordOf(name, ruleTest.test_prompt);
        return record
          ? { output: name, answer_sha256: record.answer_sha256, prompt_sha256: record.prompt_sha256, model: record.model }
          : { output: name, missing: true };
      }));
      return { ...base, evidence };
    }),
  }));
  return crypto.createHash('sha256').update(JSON.stringify({ model: list.model, repeats: list.repeats, checks })).digest('hex');
}

/** Fills `result` for every rule in verification-list.json. */
export async function judge({ archiveId, judgeModel = DEFAULT_JUDGE_MODEL, concurrency = defaultConcurrency(), env = process.env }) {
  readList(archiveId, env);
  return withArchiveLock(archiveId, env, async () => {
    const list = readList(archiveId, env);
    assertSourcesMatch(list, readManifest(archiveId, env), env);
    const runsDir = path.join(archiveDir(archiveId, env), 'runs');
    const jobs = list.checks.flatMap(({ id, tests }) => tests.map((ruleTest, index) => ({ id, testNumber: index + 1, ruleTest })));
    const results = await mapPool(jobs, concurrency, (job) => scoreTest({ ...job, repeats: list.repeats, runsDir, judgeModel, env }));
    jobs.forEach(({ ruleTest }, index) => { ruleTest.result = results[index]; });
    for (const check of list.checks) check.result = resultOf(check);
    list.judged_inputs_sha256 = judgeInputsHash(list, runsDir);
    // Stays when the results are cleared, so a finished run never passes for an unfinished one.
    list.judged_once = true;
    writeList(list, env);
    // Kept outside the list, so a finished run still counts as one if the list is lost.
    writeJson(path.join(archiveDir(archiveId, env), JUDGED_NAME), { finished_utc: new Date().toISOString() });
    return { archive_id: archiveId, judge_model: judgeModel, rules: list.checks.length, ...countVerdicts(list) };
  });
}
