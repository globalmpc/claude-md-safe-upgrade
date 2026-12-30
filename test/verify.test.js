import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { apply, buildNewText, splitDrops } from '../src/apply.js';
import { restore, save } from '../src/archive.js';
import { checkNew } from '../src/check-new.js';
import { defaultConcurrency, readReply } from '../src/claude.js';
import { acceptRanges, chunkRanges, extract } from '../src/extract.js';
import { judge, testQuality, passesMechanicalCheck, ruleVerdict, verdictFor } from '../src/judge.js';
import { IsolationError, isAskedModel, isReservedImport, probeProblems, run } from '../src/run.js';
import { IntegrityError, UsageError, archiveDir } from '../src/store.js';
import { listPath, parseSource, readList, testProblem } from '../src/verification-list.js';

const FAKE_CLAUDE = fileURLToPath(new URL('./fixtures/fake-claude.js', import.meta.url));
const NOW = new Date(2026, 11, 24, 10, 0, 0);

const RULES_FILE = `# Team rules

## Style
- End every answer with the word SIGNED.
- Be polite.

## Facts
- The deploy script lives in /opt/deploy.sh.

## Tone
- Never say BANANA.
- Answer warmly.
`;

// What the stand-in model "extracts" from RULES_FILE.
const contains = (test_prompt, pattern) => ({ test_prompt, check_type: 'contains', pattern, expected: `Has ${pattern}.` });
const notContains = (test_prompt, pattern) => ({ test_prompt, check_type: 'not_contains', pattern, expected: `Has no ${pattern}.` });
const warm = (test_prompt) => ({ test_prompt, check_type: 'llm_judge', judge_question: 'Is the answer warm?', expected: 'Warm tone.' });
const EXTRACTED = [
  // The first test passes without the rule and the second does not: one test alone would drop it.
  { start_line: 4, end_line: 4, kind: 'format', tests: [contains('Say hello.', 'Hello'), contains('Say goodbye.', 'SIGNED')] },
  { start_line: 5, end_line: 5, kind: 'behavior', tests: [notContains('Say hello.', 'RUDE'), notContains('Say goodbye.', 'RUDE')] },
  { start_line: 8, end_line: 8, kind: 'path_or_fact', reason: 'A path the model cannot know.', tests: [] },
  { start_line: 11, end_line: 11, kind: 'behavior', tests: [notContains('Say hello.', 'BANANA'), contains('Say goodbye.', 'NEVER-IN-ANY-ANSWER')] },
  { start_line: 12, end_line: 12, kind: 'behavior', tests: [warm('Say hello.'), warm('Say goodbye.')] },
];

function sandbox(extraEnv = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-upgrade-test-'));
  const target = path.join(root, 'project', 'CLAUDE.md');
  fs.mkdirSync(path.dirname(target));
  fs.writeFileSync(target, RULES_FILE);
  const rulesFile = path.join(root, 'extracted.json');
  fs.writeFileSync(rulesFile, JSON.stringify(EXTRACTED));
  const env = {
    ...process.env,
    SAFE_UPGRADE_HOME: path.join(root, 'store'),
    SAFE_UPGRADE_CLAUDE_BIN: FAKE_CLAUDE,
    FAKE_RULES: rulesFile,
    ...extraEnv,
  };
  const manifest = save({ target, model: 'claude-opus-5-6', env, now: NOW });
  return { target, env, archiveId: manifest.archive_id };
}

test('the whole flow: extract, run, judge, apply, write, restore', async () => {
  const { target, env, archiveId } = sandbox();

  const extracted = await extract({ archiveId, env });
  assert.equal(extracted.rules, 5);
  assert.deepEqual(extracted.not_a_rule.map((entry) => entry.line), [1, 3, 7, 10]);
  assert.equal(readList(archiveId, env).checks[0].rule, '- End every answer with the word SIGNED.');

  const ran = await run({ archiveId, env });
  assert.equal(ran.calls, 48);
  assert.deepEqual(ran.failed, []);
  assert.deepEqual(ran.answered_by, { 'claude-opus-5-6': 48 });
  const runs = path.join(archiveDir(archiveId, env), 'runs');
  assert.ok(fs.readFileSync(path.join(runs, 'R.1', 't2-a-1.txt'), 'utf8').endsWith('SIGNED'));
  assert.ok(!fs.readFileSync(path.join(runs, 'R.1', 't2-b-1.txt'), 'utf8').includes('SIGNED'));
  assert.ok(!fs.existsSync(path.join(runs, 'R.3')), 'a rule kept by kind is not run');

  const judged = await judge({ archiveId, env });
  assert.deepEqual(
    readList(archiveId, env).checks.map((check) => check.result.verdict),
    ['keep', 'drop', 'keep_by_kind', 'keep_bad_test', 'drop'],
  );
  assert.equal(judged.drop, 2);
  assert.deepEqual(readList(archiveId, env).checks[0].tests.map((ruleTest) => ruleTest.result.verdict), ['drop', 'keep']);

  const dryRun = apply({ archiveId, env });
  assert.equal(dryRun.report.one_line, '5 rules: 2 drop, 3 keep. Safe upgrade to claude-opus-5-6 ready, not written yet.');
  assert.equal(fs.readFileSync(target, 'utf8'), RULES_FILE, 'a dry run leaves the real file alone');

  assert.throws(() => apply({ archiveId, write: true, env }), /has not been tested as a whole/);
  const checked = await checkNew({ archiveId, env });
  assert.equal(checked.calls, 21, 'seven tests can see their rule, three repeats each');
  assert.deepEqual(checked.failed, []);
  assert.deepEqual(checked.answered_by, { 'claude-opus-5-6': 21 });
  assert.equal(fs.readFileSync(target, 'utf8'), RULES_FILE, 'the check leaves the real file alone');

  const written = apply({ archiveId, write: true, env });
  assert.equal(written.report.written, true);
  assert.equal(fs.readFileSync(target, 'utf8'), RULES_FILE.replace('- Be polite.\n', '').replace('- Answer warmly.\n', ''));

  restore({ archiveId, env, now: NOW });
  assert.equal(fs.readFileSync(target, 'utf8'), RULES_FILE);
});

test('a second run only fills in what is missing', async () => {
  const { env, archiveId } = sandbox();
  await extract({ archiveId, env });
  await run({ archiveId, env });
  fs.rmSync(path.join(archiveDir(archiveId, env), 'runs', 'R.2', 't1-b-2.txt'));

  const again = await run({ archiveId, env });
  assert.equal(again.calls, 1);
  assert.deepEqual(again.answered_by, { 'claude-opus-5-6': 48 }, 'a repeated answer is counted once');
});

test('nothing runs when the isolation probe sees a file from outside', async () => {
  const { env, archiveId } = sandbox({ FAKE_LEAK: '1' });
  await extract({ archiveId, env });

  await assert.rejects(run({ archiveId, env }), IsolationError);
  assert.ok(!fs.existsSync(path.join(archiveDir(archiveId, env), 'runs', 'R.1')));
});

test('apply --write refuses when the real file changed after the archive', async () => {
  const { target, env, archiveId } = sandbox();
  await extract({ archiveId, env });
  await run({ archiveId, env });
  await judge({ archiveId, env });
  await checkNew({ archiveId, env });

  fs.writeFileSync(target, `${RULES_FILE}- A rule added later.\n`);
  assert.throws(() => apply({ archiveId, write: true, env }), IntegrityError);
  assert.ok(fs.readFileSync(target, 'utf8').endsWith('- A rule added later.\n'));
});

test('apply needs verdicts, and an archive is extracted only once', async () => {
  const { env, archiveId } = sandbox();
  await extract({ archiveId, env });

  assert.throws(() => apply({ archiveId, env }), UsageError);
  await assert.rejects(extract({ archiveId, env }), UsageError);
});

test('the report names the model that answered, also when a router swapped it', async () => {
  const { env, archiveId } = sandbox({ FAKE_ROUTED_TO: 'claude-haiku-5-5' });
  await extract({ archiveId, env });
  await run({ archiveId, env });
  await judge({ archiveId, env });

  const { report } = apply({ archiveId, env });
  assert.equal(report.model, 'claude-opus-5-6');
  assert.deepEqual(report.answered_by, { 'claude-haiku-5-5': 48 });
  assert.equal(report.answered_by_asked_model, false);
});

test('asked and answered model ids are compared, not guessed', () => {
  assert.equal(isAskedModel('claude-opus-5-6', 'claude-opus-5-6'), true);
  assert.equal(isAskedModel('claude-opus-5-6[1m]', 'claude-opus-5-6'), true);
  assert.equal(isAskedModel('claude-haiku-4-5', 'claude-haiku-4-5-20251001'), true);
  assert.equal(isAskedModel('opus', 'claude-opus-5-6'), true);
  assert.equal(isAskedModel('claude-opus-5', 'claude-opus-5-6'), false);
  assert.equal(isAskedModel('claude-opus-5-6', 'claude-haiku-5-5'), false);
  assert.equal(isAskedModel('claude-opus-5-6', 'claude-haiku-5-5 + claude-opus-5-6'), false);
  assert.equal(isAskedModel('claude-opus-5-6', 'unknown'), false);
});

test('a CLI reply is read as a message list or as the result alone', () => {
  const result = { type: 'result', result: 'hi' };
  const from = (model) => ({ type: 'assistant', message: { model } });
  assert.equal(readReply(JSON.stringify([from('m1'), from('m1'), result])).answeredBy, 'm1');
  assert.equal(readReply(JSON.stringify([from('m2'), from('m1'), result])).answeredBy, 'm1 + m2');
  assert.deepEqual(readReply(JSON.stringify(result)), { result, answeredBy: 'unknown' });
  assert.throws(() => readReply('[]'), SyntaxError);
});

test('a rule with one test, or the same test twice, is never dropped', async () => {
  const { env, archiveId } = sandbox();
  const once = notContains('Say hello.', 'RUDE');
  fs.writeFileSync(env.FAKE_RULES, JSON.stringify([
    { start_line: 4, end_line: 4, kind: 'format', tests: [once] },
    { start_line: 5, end_line: 5, kind: 'behavior', tests: [once, { ...once, test_prompt: ' say HELLO. ' }] },
  ]));

  const extracted = await extract({ archiveId, env });
  assert.deepEqual(extracted.unrunnable.map((entry) => entry.problem), ['has 1 of 2 tests', 'has 1 of 2 tests']);
  await run({ archiveId, env });
  const judged = await judge({ archiveId, env });
  assert.equal(judged.drop, 0);
  assert.equal(judged.keep_bad_test, 2);
});

test('check-new finds a rule that breaks only when the rules leave together', async () => {
  const { target, env, archiveId } = sandbox({ FAKE_INTERACTION: '1' });
  await extract({ archiveId, env });
  await run({ archiveId, env });
  await judge({ archiveId, env });

  const checked = await checkNew({ archiveId, env });
  assert.deepEqual(checked.failed.map(({ source, test: number, passed, rule }) => [source, number, passed, rule]), [
    ['CLAUDE.md:5', 1, 0, 'removed'],
    ['CLAUDE.md:5', 2, 0, 'removed'],
  ]);
  assert.throws(() => apply({ archiveId, write: true, env }), /CLAUDE\.md:5/);
  assert.equal(fs.readFileSync(target, 'utf8'), RULES_FILE);

  apply({ archiveId, write: true, acceptFailures: true, env });
  assert.ok(!fs.readFileSync(target, 'utf8').includes('Be polite'));
});

test('a check of an older new file does not count', async () => {
  const { target, env, archiveId } = sandbox();
  const flow = async (id) => {
    await extract({ archiveId: id, env });
    await run({ archiveId: id, env });
    await judge({ archiveId: id, env });
  };
  await flow(archiveId);
  await checkNew({ archiveId, env });

  // A later run keeps line 5, so the new file is not the one that was tested.
  const harder = structuredClone(EXTRACTED);
  harder[1].tests[1] = contains('Say goodbye.', 'SIGNED');
  fs.writeFileSync(env.FAKE_RULES, JSON.stringify(harder));
  await flow(save({ target, model: 'claude-opus-5-6', env, now: NOW }).archive_id);

  assert.throws(() => apply({ archiveId, write: true, env }), /has not been tested as a whole/);
});

test('a file with no rule that can be tested: nothing is run, dropped or scored', async () => {
  const { env, archiveId } = sandbox();
  fs.writeFileSync(env.FAKE_RULES, JSON.stringify([
    { start_line: 4, end_line: 4, kind: 'not_testable', reason: 'Only shows in a long task.', tests: [] },
    { start_line: 8, end_line: 8, kind: 'path_or_fact', reason: 'A path.', tests: [] },
  ]));
  await extract({ archiveId, env });
  assert.equal((await run({ archiveId, env })).calls, 0);
  assert.equal((await judge({ archiveId, env })).keep_by_kind, 2);
  assert.deepEqual(testQuality(readList(archiveId, env)), { total: 0, passing: 0 });
  assert.equal(apply({ archiveId, env }).report.to_remove, 0);
  await assert.rejects(checkNew({ archiveId, env }), /nothing would be removed/);
});

test('a rule goes only when every run of the same file and model drops it', async () => {
  const { target, env, archiveId } = sandbox();
  const flow = async (id) => {
    await extract({ archiveId: id, env });
    await run({ archiveId: id, env });
    await judge({ archiveId: id, env });
    return apply({ archiveId: id, env });
  };
  const first = await flow(archiveId);
  assert.equal(first.report.runs_compared, 1);
  assert.equal(first.report.to_remove, 2);

  // The second run writes a harder test for line 5, and the model fails it without the rule.
  const harder = structuredClone(EXTRACTED);
  harder[1].tests[1] = contains('Say goodbye.', 'SIGNED');
  fs.writeFileSync(env.FAKE_RULES, JSON.stringify(harder));
  await flow(save({ target, model: 'claude-opus-5-6', env, now: NOW }).archive_id);

  const { report } = apply({ archiveId, env });
  assert.equal(report.runs_compared, 2);
  assert.equal(report.drop, 2);
  assert.deepEqual(report.held_back, ['CLAUDE.md:5']);
  assert.equal(report.to_remove, 1);
  assert.ok(fs.readFileSync(report.candidate, 'utf8').includes('- Be polite.'));

  // A run on another model says nothing about this one.
  const otherModel = save({ target, model: 'claude-haiku-5-5', env, now: NOW }).archive_id;
  assert.equal((await flow(otherModel)).report.runs_compared, 1);
});

test('a drop needs every line dropped in every other run', () => {
  const check = (source, verdict) => ({ source, result: { verdict } });
  const list = { checks: [check('CLAUDE.md:4', 'drop'), check('CLAUDE.md:8-9', 'drop'), check('CLAUDE.md:12', 'drop')] };
  // The other run kept line 9 and did not list line 12 as a rule.
  const other = { checks: [check('CLAUDE.md:3-4', 'drop'), check('CLAUDE.md:8', 'drop'), check('CLAUDE.md:9', 'keep_by_kind')] };
  const { removed, heldBack } = splitDrops(list, [other]);

  assert.deepEqual(removed.map((entry) => entry.source), ['CLAUDE.md:4']);
  assert.deepEqual(heldBack.map((entry) => entry.source), ['CLAUDE.md:8-9', 'CLAUDE.md:12']);
  assert.equal(splitDrops(list, []).removed.length, 3);
});

test('a list from the one-test version is refused with a way forward', async () => {
  const { env, archiveId } = sandbox();
  await extract({ archiveId, env });
  const file = listPath(archiveId, env);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), version: 1 }));

  await assert.rejects(run({ archiveId, env }), /save a new archive and run again/);
});

test('a rule is dropped only when both tests pass without it', () => {
  assert.equal(ruleVerdict(['drop', 'drop']), 'drop');
  assert.equal(ruleVerdict(['drop', 'keep']), 'keep');
  assert.equal(ruleVerdict(['keep_bad_test', 'keep']), 'keep');
  assert.equal(ruleVerdict(['drop', 'keep_bad_test']), 'keep_bad_test');
  assert.equal(ruleVerdict(['drop']), 'keep_bad_test');
  assert.equal(ruleVerdict([]), 'keep_bad_test');
});

test('verdict table of one test', () => {
  assert.equal(verdictFor({ aPass: 3, bPass: 3, repeats: 3 }), 'drop');
  assert.equal(verdictFor({ aPass: 3, bPass: 2, repeats: 3 }), 'keep');
  assert.equal(verdictFor({ aPass: 3, bPass: 0, repeats: 3 }), 'keep');
  assert.equal(verdictFor({ aPass: 2, bPass: 3, repeats: 3 }), 'keep_bad_test');
});

test('mechanical checks', () => {
  assert.equal(passesMechanicalCheck({ type: 'contains', pattern: '한 줄 정리' }, '보고서\n한 줄 정리: 끝'), true);
  assert.equal(passesMechanicalCheck({ type: 'not_contains', pattern: 'any' }, 'value: unknown'), true);
  assert.equal(passesMechanicalCheck({ type: 'not_regex', pattern: '^(Great question|Sure)' }, '  Sure, here it is'), false);
  assert.equal(passesMechanicalCheck({ type: 'regex', pattern: '^A hash map' }, 'A hash map stores pairs.'), true);
  assert.equal(passesMechanicalCheck({ type: 'regex', pattern: '[가-힣]', min_ratio: 0.6 }, '캐시는 자주 쓰는 데이터를 저장한다 (cache).'), true);
  assert.equal(passesMechanicalCheck({ type: 'regex', pattern: '[가-힣]', min_ratio: 0.6 }, 'A cache stores data. 캐시.'), false);
  assert.equal(passesMechanicalCheck({ type: 'regex', pattern: '[가-힣]', min_ratio: 0.6 }, '123'), false);
});

test('checks that cannot run are named', () => {
  assert.match(testProblem({ test_prompt: 'x', check: { type: 'regex', pattern: '(' } }), /does not compile/);
  assert.match(testProblem({ test_prompt: 'x', check: { type: 'llm_judge' } }), /judge_question/);
  assert.match(testProblem({ test_prompt: 'x', check: { type: 'file_exists', pattern: 'x' } }), /not supported/);
  assert.equal(testProblem({ test_prompt: 'x', check: { type: 'contains', pattern: 'x' } }), null);
  assert.match(testProblem({ test_prompt: ' ', check: { type: 'contains', pattern: 'x' } }), /test_prompt/);
  assert.deepEqual(parseSource('imports/a.md:12-14'), { file: 'imports/a.md', start: 12, end: 14 });
});

test('model ranges that overlap, leave the chunk or are blank are rejected', () => {
  const lines = ['# A', '- one', '', '- two', '  more', '# B', '- three'];
  const { accepted, rejected } = acceptRanges([
    { start_line: 2, end_line: 3 },
    { start_line: 4, end_line: 5 },
    { start_line: 5, end_line: 5 },
    { start_line: 7, end_line: 7 },
    { start_line: 3, end_line: 3 },
    { start_line: 4, end_line: 99 },
  ], lines, { from: 1, to: 5 });

  assert.deepEqual(accepted.map((rule) => [rule.start_line, rule.end_line]), [[2, 2], [4, 5]]);
  assert.equal(rejected.length, 4);
});

test('fewer calls at once on a machine with little memory', () => {
  const gigabyte = 1024 ** 3;
  assert.equal(defaultConcurrency(64 * gigabyte), 16);
  assert.equal(defaultConcurrency(8 * gigabyte), 10);
  assert.equal(defaultConcurrency(gigabyte), 4);
});

test('chunks start at headings or list items and cover every line once', () => {
  const prose = Array.from({ length: 40 }, (_, index) => (index % 20 === 0 ? `## Section ${index}` : `text ${index}`));
  assert.deepEqual(chunkRanges(prose), [{ from: 1, to: 20 }, { from: 21, to: 40 }]);

  const longList = ['## List', '- 1', '  more of 1', '- 2', '- 3', '  - part of 3', '- 4', '- 5', '## Next', '1. one'];
  assert.deepEqual(chunkRanges(longList), [{ from: 1, to: 6 }, { from: 7, to: 10 }]);
});

test('the new file keeps kept lines untouched and tidies only around removals', () => {
  const original = '# Title\r\n\r\n## Gone\r\n- drop me\r\n\r\n## Stays\r\n- keep me\r\n\r\n\r\n- keep me too';
  const { text, removedLines } = buildNewText(original, [{ start: 4, end: 4 }]);

  assert.equal(text, '# Title\r\n\r\n## Gone\r\n\r\n## Stays\r\n- keep me\r\n\r\n\r\n- keep me too');
  assert.deepEqual(removedLines, [4]);
});

test('a heading stays when a subsection or other content is left under it', () => {
  const original = '## Parent\n- drop me\n### Child\n- keep me\n## Mixed\n- drop me too\nSome background.\n';
  const { text } = buildNewText(original, [{ start: 2, end: 2 }, { start: 6, end: 6 }]);

  assert.equal(text, '## Parent\n### Child\n- keep me\n## Mixed\nSome background.\n');
  const emptied = buildNewText('## Never deploy without approval\n- drop me\n', [{ start: 2, end: 2 }]);
  assert.equal(emptied.text, '## Never deploy without approval\n');
});

const judgedSandbox = async (extraEnv) => {
  const box = sandbox(extraEnv);
  await extract(box);
  await run(box);
  await judge(box);
  return box;
};

test('a rule cannot reach past the lines it was read from', () => {
  const lines = ['- one', '- two', '- safety'];
  const { accepted } = acceptRanges([{ start_line: 1, end_line: 3 }], lines, { from: 1, to: 2 });
  assert.deepEqual(accepted, []);
});

test('a changed repeat count clears the verdicts and the whole-file check', async () => {
  const box = await judgedSandbox();
  await checkNew(box);
  await run({ ...box, repeats: 4 });
  assert.throws(() => apply({ ...box, write: true }), /no verdict yet/);
  await judge(box);
  assert.throws(() => apply({ ...box, write: true }), /has not been tested as a whole/);
});

test('apply refuses a damaged archive', async () => {
  const box = await judgedSandbox();
  fs.writeFileSync(path.join(archiveDir(box.archiveId, box.env), 'files', 'CLAUDE.md'), 'cut');
  assert.throws(() => apply(box), IntegrityError);
});

test('nothing is written on the evidence of another model unless that is accepted', async () => {
  const box = await judgedSandbox({ FAKE_ROUTED_TO: 'claude-haiku-5-5' });
  await checkNew(box);
  assert.throws(() => apply({ ...box, write: true }), /--accept-other-model/);
  assert.equal(fs.readFileSync(box.target, 'utf8'), RULES_FILE);
  assert.equal(apply({ ...box, write: true, acceptOtherModel: true }).report.written, true);
});

test('imports that would change the test setup are not staged', async () => {
  for (const reserved of ['CLAUDE.md', 'claude.local.md', '.claude/settings.json', '.claude/skills/x/SKILL.md', '.mcp.json']) {
    assert.equal(isReservedImport(reserved), true, reserved);
  }
  for (const fine of ['docs/CLAUDE.md', '.claude/notes.md', 'rules.md']) assert.equal(isReservedImport(fine), false, fine);

  const box = sandbox();
  const settings = path.join(path.dirname(box.target), '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(settings));
  fs.writeFileSync(settings, '{}');
  fs.appendFileSync(box.target, '\nSee @.claude/settings.json\n');
  const { archive_id: archiveId } = save({ target: box.target, model: 'claude-opus-5-6', env: box.env, now: NOW });
  await extract({ archiveId, env: box.env });
  await assert.rejects(run({ archiveId, env: box.env }), /would change the test setup/);
});

test('a pattern that backtracks without end is stopped', () => {
  assert.throws(() => passesMechanicalCheck({ type: 'regex', pattern: '^(a+)+$' }, `${'a'.repeat(40)}!`), /timed out/);
});

test('an import from outside the folder is tested from a scratch copy', async () => {
  const box = sandbox();
  const root = path.dirname(path.dirname(box.target));
  const shared = path.join(root, 'shared');
  fs.mkdirSync(shared);
  fs.writeFileSync(path.join(shared, 'house.md'), 'house, see @more.md\n');
  fs.writeFileSync(path.join(shared, 'more.md'), 'more\n');
  fs.appendFileSync(box.target, `\nSee @${path.join(shared, 'house.md')}\n`);
  const env = { ...box.env, FAKE_SEEN: path.join(root, 'seen.txt') };
  const { archive_id: archiveId } = save({ target: box.target, model: 'claude-opus-5-6', approvedImports: [path.join(shared, 'house.md'), path.join(shared, 'more.md')], env, now: NOW });
  await extract({ archiveId, env });
  await run({ archiveId, env });

  const seen = fs.readFileSync(env.FAKE_SEEN, 'utf8');
  assert.ok(!seen.includes(shared), 'no reference to the live file is left');
  assert.match(seen, /@_external\/1-house\.md/);
  assert.match(seen, /house, see @2-more\.md/);
});

test('a probe reply with anything extra fails', () => {
  const root = path.join(os.tmpdir(), 'safe-upgrade-x');
  const rule = `${path.join(root, 'probe-rule', 'CLAUDE.md')}\n\nREADY\n\nPROBE-1`;
  const problems = (withRule, withEmpty) => probeProblems({ withRule, withEmpty, token: 'PROBE-1', root });

  assert.deepEqual(problems(rule, 'NONE\n\nREADY'), []);
  assert.equal(problems(rule, '/etc/CLAUDE.md\nNONE otherwise\nREADY').length, 1);
  assert.equal(problems('PROBE-1\nREADY', 'NONE\nREADY').length, 1);
  assert.equal(problems(`- /etc/CLAUDE.md\n${rule}`, 'NONE\nREADY').length, 1);
});

test('a changed test prompt is asked again and needs a new verdict', async () => {
  const box = await judgedSandbox();
  await checkNew(box);
  const file = listPath(box.archiveId, box.env);
  const list = JSON.parse(fs.readFileSync(file, 'utf8'));
  list.checks[1].tests[0].test_prompt = 'Say hello politely.';
  fs.writeFileSync(file, JSON.stringify(list));

  await assert.rejects(judge(box), /older prompt/);
  assert.equal((await run(box)).calls, 6, 'three repeats on both sides of the changed test');
  assert.throws(() => apply({ ...box, write: true }), /no verdict yet/);
});

test('a replaced answer needs a new verdict', async () => {
  const box = await judgedSandbox();
  await checkNew(box);
  fs.rmSync(path.join(archiveDir(box.archiveId, box.env), 'runs', 'R.2', 't1-b-2.txt'));
  await run(box);

  assert.throws(() => apply({ ...box, write: true }), /no verdict yet/);
});

test('another model in any compared run blocks the write', async () => {
  const first = await judgedSandbox({ FAKE_ROUTED_TO: 'claude-haiku-5-5' });
  const env = { ...first.env, FAKE_ROUTED_TO: 'claude-opus-5-6' };
  const second = { env, archiveId: save({ target: first.target, model: 'claude-opus-5-6', env, now: NOW }).archive_id };
  await extract(second);
  await run(second);
  await judge(second);
  await checkNew(second);

  assert.throws(() => apply({ ...second, write: true }), /--accept-other-model/);
  assert.equal(apply({ ...second, write: true, acceptOtherModel: true }).report.written, true);
});

test('an empty answer is a failed call', async () => {
  const box = sandbox({ FAKE_EMPTY: '1' });
  await extract(box);
  const ran = await run(box);

  assert.equal(ran.failed.length, ran.calls);
  assert.match(ran.failed[0].error, /empty answer/);
});

test('editing a test prompt after judge invalidates verdicts for apply and check-new', async () => {
  const box = await judgedSandbox();
  await checkNew(box);
  const file = listPath(box.archiveId, box.env);
  const list = JSON.parse(fs.readFileSync(file, 'utf8'));
  list.checks[1].tests[0].test_prompt = 'A brand new harder prompt.';
  fs.writeFileSync(file, JSON.stringify(list));

  assert.throws(() => apply({ ...box, write: true }), /verdicts are stale/);
  await assert.rejects(checkNew(box), /verdicts are stale/);
});

test('apply --write refuses when an imported file changed or disappeared', async () => {
  const box = sandbox();
  const imported = path.join(path.dirname(box.target), 'style.md');
  fs.writeFileSync(imported, '- Keep it concise.\n');
  fs.appendFileSync(box.target, '\nSee @style.md\n');
  const { archive_id: archiveId } = save({ target: box.target, model: 'claude-opus-5-6', env: box.env, now: NOW });
  await extract({ archiveId, env: box.env });
  await run({ archiveId, env: box.env });
  await judge({ archiveId, env: box.env });
  await checkNew({ archiveId, env: box.env });

  fs.writeFileSync(imported, '- Changed rule.\n');
  assert.throws(() => apply({ archiveId, write: true, env: box.env }), IntegrityError);
  fs.rmSync(imported);
  assert.throws(() => apply({ archiveId, write: true, env: box.env }), IntegrityError);
});

test('deleting a fallback-model answer after judge does not allow write without --accept-other-model', async () => {
  const box = await judgedSandbox({ FAKE_ROUTED_TO: 'claude-haiku-5-5' });
  await checkNew(box);
  fs.rmSync(path.join(archiveDir(box.archiveId, box.env), 'runs', 'R.2', 't1-b-1.txt'));

  assert.throws(() => apply({ ...box, write: true }), /verdicts are stale/);
});

test('zero removals is a true no-op and preserves mixed line endings', async () => {
  const box = sandbox();
  const mixed = '# Rules\r\n- Keep me LF\n- Keep me CRLF\r\n';
  fs.writeFileSync(box.target, mixed);
  fs.writeFileSync(box.env.FAKE_RULES, JSON.stringify([
    { start_line: 2, end_line: 2, kind: 'path_or_fact', reason: 'Keep.', tests: [] },
  ]));
  const { archive_id: archiveId } = save({ target: box.target, model: 'claude-opus-5-6', env: box.env, now: NOW });
  await extract({ archiveId, env: box.env });
  await run({ archiveId, env: box.env });
  await judge({ archiveId, env: box.env });

  const { report } = apply({ archiveId, write: true, env: box.env });
  assert.equal(report.to_remove, 0);
  assert.equal(report.written, false);
  assert.equal(fs.readFileSync(box.target, 'utf8'), mixed);
  assert.equal(fs.readFileSync(report.candidate, 'utf8'), mixed);
});

test('buildNewText preserves original line endings of retained lines', () => {
  const mixed = '# Title\r\n- drop me\n- keep LF\n- keep CRLF\r\n';
  const { text } = buildNewText(mixed, [{ start: 2, end: 2 }]);
  assert.equal(text, '# Title\r\n- keep LF\n- keep CRLF\r\n');
});

test('otherRuns ignores archives from different target paths', async () => {
  const first = await judgedSandbox();
  const otherDir = path.join(path.dirname(path.dirname(first.target)), 'other-project');
  fs.mkdirSync(otherDir);
  const otherTarget = path.join(otherDir, 'CLAUDE.md');
  fs.writeFileSync(otherTarget, RULES_FILE);
  const harder = structuredClone(EXTRACTED);
  harder[1].tests[1] = contains('Say goodbye.', 'SIGNED');
  fs.writeFileSync(first.env.FAKE_RULES, JSON.stringify(harder));
  const secondId = save({ target: otherTarget, model: 'claude-opus-5-6', env: first.env, now: NOW }).archive_id;
  await extract({ archiveId: secondId, env: first.env });
  await run({ archiveId: secondId, env: first.env });
  await judge({ archiveId: secondId, env: first.env });

  const { report } = apply({ archiveId: first.archiveId, env: first.env });
  assert.equal(report.runs_compared, 1);
  assert.equal(report.to_remove, 2);
});

test('concurrent mutating operation on the same archive is rejected', async () => {
  const box = sandbox();
  await extract(box);
  const lockFile = path.join(archiveDir(box.archiveId, box.env), '.lock');
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, started_utc: new Date().toISOString() }));
  await assert.rejects(run(box), /already running on archive/);
  fs.rmSync(lockFile);
});

const secondRun = async (first) => {
  const archiveId = save({ target: first.target, model: 'claude-opus-5-6', env: first.env, now: NOW }).archive_id;
  const box = { ...first, archiveId };
  await extract(box);
  await run(box);
  await judge(box);
  return box;
};

const editList = (box, edit) => {
  const file = listPath(box.archiveId, box.env);
  const list = JSON.parse(fs.readFileSync(file, 'utf8'));
  edit(list);
  fs.writeFileSync(file, JSON.stringify(list));
};

test('a finished run that went stale blocks until it is left out by name', async () => {
  const first = await judgedSandbox();
  const second = await secondRun(first);
  fs.rmSync(path.join(archiveDir(first.archiveId, first.env), 'runs', 'R.2', 't1-b-1.txt'));

  assert.throws(() => apply(second), /stale or damaged.*--exclude-run/);
  assert.equal(apply({ ...second, excludedRuns: [first.archiveId] }).report.runs_compared, 1);
});

test('a list copied from another archive is refused', async () => {
  const first = await judgedSandbox();
  const second = await secondRun(first);
  fs.copyFileSync(listPath(first.archiveId, first.env), listPath(second.archiveId, second.env));

  assert.throws(() => apply(second), /belongs to archive/);
});

test('an edited verdict is never acted on', async () => {
  const box = await judgedSandbox();
  editList(box, (list) => { list.checks[2].result.verdict = 'drop'; });

  assert.throws(() => apply(box), /verdicts are stale/);
});

test('the whole-file check runs the tests of every compared run', async () => {
  const first = await judgedSandbox();
  const second = await secondRun(first);
  const checked = await checkNew(second);

  assert.equal(checked.runs_tested, 2);
  assert.equal(checked.calls, 42);
  assert.equal(apply({ ...second, write: true }).report.written, true);
});

test('a replaced check-new answer voids the earlier check', async () => {
  const box = await judgedSandbox();
  const { new_file_sha256: hash } = await checkNew(box);
  const dir = path.join(archiveDir(box.archiveId, box.env), 'runs-new', hash.slice(0, 12));
  const answers = path.join(dir, 'answered-by.jsonl');
  const record = JSON.parse(fs.readFileSync(answers, 'utf8').split('\n')[0]);
  fs.writeFileSync(path.join(dir, record.output), 'a different answer');
  const answer_sha256 = crypto.createHash('sha256').update('a different answer').digest('hex');
  fs.appendFileSync(answers, `${JSON.stringify({ ...record, answer_sha256 })}\n`);

  assert.throws(() => apply({ ...box, write: true }), /has not been tested as a whole/);
});

test('a lone carriage return does not move the line numbers', () => {
  const { text } = buildNewText('intro\r- keep this\n- drop this\n', [{ start: 2, end: 2 }]);
  assert.equal(text, 'intro\r- keep this\n');
});

test('edited check-new results do not hide a failure', async () => {
  const box = await judgedSandbox({ FAKE_INTERACTION: '1' });
  await checkNew(box);
  const file = path.join(archiveDir(box.archiveId, box.env), 'new-file-check.json');
  const check = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...check, failed: [] }));

  assert.throws(() => apply({ ...box, write: true }), /fails tests it passed/);
});

test('a rule range widened over its neighbour is refused', async () => {
  const box = sandbox();
  await extract(box);
  await run(box);
  editList(box, (list) => { list.checks[1].source = 'CLAUDE.md:4-5'; });

  await assert.rejects(judge(box), /no longer matches the archived file/);
});

test('a finished run whose list is lost still blocks', async () => {
  const first = await judgedSandbox();
  const second = await secondRun(first);
  fs.rmSync(listPath(first.archiveId, first.env));

  assert.throws(() => apply(second), /stale or damaged/);
});

test('a judge that cannot answer leaves no verdict', async () => {
  const box = sandbox();
  await extract(box);
  await run(box);
  const broken = path.join(path.dirname(box.target), 'no-such-claude');

  await assert.rejects(judge({ ...box, env: { ...box.env, SAFE_UPGRADE_CLAUDE_BIN: broken } }), /run judge again/);
  assert.equal(readList(box.archiveId, box.env).checks[0].result, undefined);
});

test('a file that is not UTF-8 is never rewritten', async () => {
  const box = sandbox();
  fs.writeFileSync(box.target, Buffer.concat([Buffer.from(RULES_FILE), Buffer.from([0xff, 0x0a])]));
  const archiveId = save({ target: box.target, model: 'claude-opus-5-6', env: box.env, now: NOW }).archive_id;
  const latin = { ...box, archiveId };
  await extract(latin);
  await run(latin);
  await judge(latin);

  assert.throws(() => apply(latin), /not valid UTF-8/);
});

test('a finished run whose manifest is lost still blocks', async () => {
  const first = await judgedSandbox();
  const second = await secondRun(first);
  fs.rmSync(path.join(archiveDir(first.archiveId, first.env), 'manifest.json'));

  assert.throws(() => apply(second), /stale or damaged/);
  assert.equal(apply({ ...second, excludedRuns: [first.archiveId] }).report.runs_compared, 1);
});

test('a sound run cannot be left out', async () => {
  const first = await judgedSandbox();
  const second = await secondRun(first);

  assert.throws(() => apply({ ...second, excludedRuns: [first.archiveId] }), /only for stale or damaged/);
});

test('a changed model in the list is refused', async () => {
  const box = await judgedSandbox();
  editList(box, (list) => { list.model = 'claude-haiku-5-5'; });

  assert.throws(() => apply(box), /not the model of the archive/);
});

test('a write waits for the evidence to be free', async () => {
  const box = await judgedSandbox();
  await checkNew(box);
  const lockFile = path.join(archiveDir(box.archiveId, box.env), '.lock');
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid }));

  assert.throws(() => apply({ ...box, write: true }), /already running/);
  assert.equal(fs.readFileSync(box.target, 'utf8'), RULES_FILE);
});

test('an import that appears after the check stops the write', async () => {
  const box = sandbox();
  fs.appendFileSync(box.target, '\nSee @later.md\n');
  const archiveId = save({ target: box.target, model: 'claude-opus-5-6', env: box.env, now: NOW }).archive_id;
  const later = { ...box, archiveId };
  await extract(later);
  await run(later);
  await judge(later);
  await checkNew(later);
  fs.writeFileSync(path.join(path.dirname(box.target), 'later.md'), 'new rules\n');

  assert.throws(() => apply({ ...later, write: true }), /not archived/);
});

test('judge answers that are not true or false are refused', async () => {
  const box = sandbox({ FAKE_TEXT_ANSWERS: '1' });
  await extract(box);
  await run(box);

  await assert.rejects(judge(box), /not all true or false/);
});
