#!/usr/bin/env node
// One command that runs the whole flow on a real file and prints the proof.
// A dry run: the target file is never written.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { archivedPath, assertTargetAllowed, list as listArchives, sha256 } from '../src/archive.js';
import { countVerdicts, testQuality } from '../src/judge.js';
import { PROBE_NAME, isAskedModel } from '../src/run.js';
import { UsageError, archiveDir, expandHome } from '../src/store.js';
import { KINDS, LIST_VERSION, TESTS_PER_RULE, isKeptByKind, listPath, parseSource, readList } from '../src/verification-list.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PACKAGE_NAME = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).name;
const TIME_LIMIT_SECONDS = 300;
const OLD_FILE_PASS_TARGET = 0.9;
const RUN_ATTEMPTS = 3;
const VERDICTS = ['drop', 'keep', 'keep_bad_test', 'keep_by_kind'];

const IS_INSTALLED = ROOT.includes('node_modules');
const SELF = IS_INSTALLED ? `npx ${PACKAGE_NAME}` : 'node scripts/dry-run.js';

const HELP = `dry-run: run Safe Upgrade CLAUDE.md end to end without writing the file, and print the proof

Usage:
  ${SELF}
      live run on ~/.claude/CLAUDE.md (about 5 minutes)
  ${SELF} --replay
      no model calls: show the newest finished run again

Flags:
  --target <file>   the CLAUDE.md to test (default ~/.claude/CLAUDE.md)
  --model <id>      the new model (default claude-opus-5-6)
  --allow-external-import <path>  approve one imported file outside the target's folder (repeatable)
  --allow-external-target   follow a target that links to a file outside its folder
  --show-rules      also print the text of every rule (it is your private file: off by default)

Nothing is written to the target file. Every run is kept in ~/.safe-upgrade-claude-md/archive/.
`;

const colour = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code, text) => (colour ? `\u001b[${code}m${text}\u001b[0m` : text);
const bold = (text) => paint('1', text);
const dim = (text) => paint('2', text);
const good = (text) => paint('32', text);
const bad = (text) => paint('31', text);
const warn = (text) => paint('33', text);
const say = (text = '') => process.stdout.write(`${text}\n`);
const mark = (ok) => (ok ? good('PASS') : bad('FAIL'));
const short = (filePath) => filePath.replace(os.homedir(), '~');
const percent = (part, whole) => `${Math.round((part / whole) * 100)}%`;

class DryRunError extends Error {}

function countLines(text) {
  const lines = text.split(/\r?\n/);
  return lines.at(-1) === '' ? lines.length - 1 : lines.length;
}

function section(title) {
  say();
  say(bold(title));
}

function indent(text) {
  return text.trimEnd().split('\n').map((line) => `    ${line}`).join('\n');
}

/** Runs one of the tool's own commands and shows a running clock while it works. */
function runCommand(label, args) {
  say(dim(`  $ ${label}`));
  const started = Date.now();
  const elapsed = () => Math.round((Date.now() - started) / 100) / 10;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const clock = colour ? setInterval(() => process.stdout.write(`\r    working ${Math.floor(elapsed())} s `), 1000) : null;
    child.on('close', (code) => {
      if (clock) {
        clearInterval(clock);
        process.stdout.write('\r\u001b[2K');
      }
      resolve({ code, stdout, stderr, seconds: elapsed() });
    });
  });
}

async function mustRun(label, args) {
  const result = await runCommand(label, args);
  if (result.code !== 0) throw new DryRunError(`${label} failed:\n${(result.stderr || result.stdout).trim()}`);
  return result;
}

async function unitTests() {
  if (!fs.existsSync(path.join(ROOT, 'test'))) {
    say('    not in the npm package; they run in the repository');
    return;
  }
  const files = fs.readdirSync(path.join(ROOT, 'test')).filter((name) => name.endsWith('.test.js')).map((name) => path.join('test', name));
  const result = await runCommand('node --test test/*.test.js', ['--test', ...files]);
  const count = (name) => Number(new RegExp(`^(?:#|ℹ) ${name} (\\d+)`, 'm').exec(result.stdout)?.[1] ?? Number.NaN);
  const ok = result.code === 0 && count('fail') === 0 && count('pass') > 0;
  say(`    ${count('pass')} pass, ${count('fail')} fail  ${mark(ok)}  ${dim(`(${result.seconds} s)`)}`);
  if (!ok) throw new DryRunError('the unit tests do not pass; stopping before any model call');
}

async function liveRun(target, model, allowFlags) {
  const archiveBin = path.join('bin', 'safe-upgrade-archive.js');
  const verifyBin = path.join('bin', 'safe-upgrade-verify.js');
  const started = Date.now();

  const saved = await mustRun(`safe-upgrade-archive save ${short(target)} --model ${model}`, [archiveBin, 'save', target, '--model', model, '--json', ...allowFlags]);
  const archiveId = JSON.parse(saved.stdout).archive_id;
  say(`    archived as ${bold(archiveId)}`);

  say(indent((await mustRun(`safe-upgrade-verify extract ${archiveId}`, [verifyBin, 'extract', archiveId])).stdout));

  for (let attempt = 1; ; attempt += 1) {
    const result = await runCommand(`safe-upgrade-verify run ${archiveId}`, [verifyBin, 'run', archiveId]);
    say(indent(result.stdout || result.stderr));
    if (result.code === 0) break;
    if (attempt === RUN_ATTEMPTS) throw new DryRunError(`some model calls still fail after ${RUN_ATTEMPTS} attempts; try again later, or show the last finished run with --replay`);
    say(warn('    some calls failed; running again, finished answers are kept'));
  }

  say(indent((await mustRun(`safe-upgrade-verify judge ${archiveId}`, [verifyBin, 'judge', archiveId])).stdout));
  await mustRun(`safe-upgrade-verify apply ${archiveId}   (dry run)`, [verifyBin, 'apply', archiveId, '--json']);
  say('    candidate file built, nothing written to the real file');
  return { archiveId, wallSeconds: Math.round((Date.now() - started) / 100) / 10 };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function isFinished(manifest) {
  // Runs from before the two-test method are left out: their verdicts are not comparable.
  return fs.existsSync(path.join(archiveDir(manifest.archive_id), 'upgrade-report.json'))
    && readJson(listPath(manifest.archive_id)).version === LIST_VERSION;
}

/** Every finished run of this exact file content, oldest first. */
function finishedRunsOf(target, contentHash, model) {
  return listArchives()
    .filter((manifest) => manifest.target === target && manifest.model === model && manifest.files[0].sha256 === contentHash && isFinished(manifest))
    .reverse()
    .map((manifest) => ({
      id: manifest.archive_id,
      archivedFile: archivedPath(manifest, manifest.files[0]),
      archivedHash: manifest.files[0].sha256,
      list: readList(manifest.archive_id),
      report: readJson(path.join(archiveDir(manifest.archive_id), 'upgrade-report.json')),
    }));
}

function testedChecks(list) {
  return list.checks.filter((check) => !isKeptByKind(check));
}

function showResult(run, lineCount, wallSeconds) {
  const { report, list } = run;
  const tested = testedChecks(list);
  section('RESULT');
  const row = (label, count, note = '') => say(`  ${label.padEnd(22)}${String(count).padStart(4)}   ${dim(note)}`);
  row('rules found', report.rules);
  row('kept without a test', report.keep_by_kind, 'paths, facts, safety rules, and rules one answer cannot test');
  row('tested', tested.length, `${tested.length} rules, ${TESTS_PER_RULE} tests each, ${list.repeats} repeats x 2 sides`);
  row('drop', report.drop, 'the new model passes both tests without the rule');
  row('keep', report.keep, 'the new model fails at least one test without the rule');
  row('keep, bad test', report.keep_bad_test, 'a test fails even with the old file, so the rule stays');
  row('to remove', report.to_remove, report.runs_compared === 1
    ? 'based on this run only; run again, a rule goes only when every run drops it'
    : `dropped by all ${report.runs_compared} runs of this file; ${report.held_back.length} more stay because another run kept them`);
  row('lines that would go', report.lines_removed, `of ${lineCount}; ${report.bytes_before} to ${report.bytes_after} bytes`);

  say();
  say(`  ${'kind'.padEnd(14)}${VERDICTS.map((verdict) => verdict.padStart(15)).join('')}`);
  for (const kind of KINDS) {
    const ofKind = list.checks.filter((check) => check.kind === kind);
    if (ofKind.length === 0) continue;
    const cells = VERDICTS.map((verdict) => String(ofKind.filter((check) => check.result.verdict === verdict).length).padStart(15));
    say(`  ${kind.padEnd(14)}${cells.join('')}`);
  }

  const steps = Object.entries(report.timings).map(([step, timing]) => `${step} ${timing.seconds} s`).join(' + ');
  section(`TIME  ${dim(`limit ${TIME_LIMIT_SECONDS} s`)}`);
  say(`  ${steps} = ${bold(`${report.seconds_total} s`)}  ${mark(report.seconds_total <= TIME_LIMIT_SECONDS)}`);
  if (wallSeconds !== undefined) say(`  wall clock from archive to candidate file: ${wallSeconds} s  ${mark(wallSeconds <= TIME_LIMIT_SECONDS)}`);
}

function showModel({ report }) {
  section('MODEL');
  say(`  asked for     ${report.model}`);
  const answered = Object.entries(report.answered_by);
  for (const [model, count] of answered) {
    say(`  answered by   ${model.padEnd(28)}${String(count).padStart(5)} answers  ${isAskedModel(report.model, model) ? good('PASS') : bad('OTHER MODEL')}`);
  }
  if (answered.length === 0) say('  not applicable: no rule was tested');
  else if (!report.answered_by_asked_model) say(bad(`  The verdicts are not about ${report.model}. Check for a model router or a fallback.`));
}

function showSafety(run, target, hashBefore) {
  const probe = readJson(path.join(archiveDir(run.id), 'runs', PROBE_NAME));
  const hashNow = sha256(fs.readFileSync(target));
  section('SAFETY');
  say(`  test runs cannot see the real file   ${mark(probe.ok)}`);
  say(dim(`    probe with one made-up rule: the model named only a file in the scratch folder and the rule's token`));
  say(dim(`    probe with an empty file:    the model answered ${JSON.stringify(probe.with_empty.split('\n')[0])}`));
  say(`  real file untouched                  ${mark(hashNow === hashBefore && hashNow === run.archivedHash)}`);
  say(dim(`    sha256 before  ${hashBefore}`));
  say(dim(`    sha256 after   ${hashNow}`));
  say(dim(`    in the archive ${run.archivedHash}`));
  return probe.ok && hashNow === hashBefore && hashNow === run.archivedHash;
}

function showOldFilePassRate(run) {
  const { passing, total } = testQuality(run.list);
  section(`TEST QUALITY  ${dim(`target ${OLD_FILE_PASS_TARGET * 100}%`)}`);
  if (total === 0) {
    say('  not applicable: no rule was tested');
    return;
  }
  const ok = passing / total >= OLD_FILE_PASS_TARGET;
  say(`  tests that pass ${run.list.repeats} of ${run.list.repeats} with the old file: ${passing} of ${total} (${percent(passing, total)})  ${ok ? good('PASS') : warn('BELOW TARGET')}`);
}

/** The same file tested more than once: does a rule get the same verdict each time? */
function showRepeatability(runs) {
  section(`REPEATABILITY  ${dim('same file, every finished run, each with freshly written tests')}`);
  say(`  ${'run'.padEnd(32)}${['rules', 'drop', 'keep', 'bad test', 'by kind', 'seconds'].map((head) => head.padStart(10)).join('')}`);
  for (const { id, list, report } of runs) {
    const counts = countVerdicts(list);
    const cells = [report.rules, counts.drop, counts.keep, counts.keep_bad_test, counts.keep_by_kind, report.seconds_total];
    say(`  ${id.padEnd(32)}${cells.map((cell) => String(cell).padStart(10)).join('')}`);
  }
  if (runs.length < 2) {
    say(dim('  one run so far: run again to see whether the verdicts repeat'));
    return;
  }
  const verdictsByLine = new Map();
  for (const { list } of runs) {
    for (const check of testedChecks(list)) {
      const line = parseSource(check.source).start;
      verdictsByLine.set(line, [...(verdictsByLine.get(line) ?? []), check.result.verdict]);
    }
  }
  const inEveryRun = [...verdictsByLine].filter(([, verdicts]) => verdicts.length === runs.length);
  const changed = inEveryRun.filter(([, verdicts]) => new Set(verdicts).size > 1).map(([line]) => line).sort((a, b) => a - b);
  const linesWhere = (matches) => inEveryRun.filter(([, verdicts]) => matches(verdicts.filter((verdict) => verdict === 'drop').length))
    .map(([line]) => line).sort((x, y) => x - y);
  const droppedAlways = linesWhere((drops) => drops === runs.length);
  const droppedSometimes = linesWhere((drops) => drops > 0 && drops < runs.length);
  say();
  say(`  rules tested in all ${runs.length} runs      ${inEveryRun.length}`);
  say(`  same verdict every time        ${inEveryRun.length - changed.length}`);
  say(`  verdict changed between runs   ${changed.length === 0 ? good('0') : warn(String(changed.length))}${changed.length > 0 ? `   ${dim(`lines ${changed.join(', ')}`)}` : ''}`);
  say(`  dropped in every run           ${droppedAlways.length}`);
  say(`  dropped in some runs only      ${droppedSometimes.length === 0 ? good('0') : warn(String(droppedSometimes.length))}${droppedSometimes.length > 0 ? `   ${dim(`lines ${droppedSometimes.join(', ')}`)}` : ''}`);
  if (droppedSometimes.length > 0) say(warn('  These stay in the file. Only rules dropped in every run are removed.'));
}

function showRules(run) {
  section('RULES');
  const original = fs.readFileSync(run.archivedFile, 'utf8').split(/\r?\n/);
  for (const check of run.list.checks) {
    const { start } = parseSource(check.source);
    const { verdict } = check.result;
    const score = check.tests.map(({ result }) => `A${result.a_pass} B${result.b_pass}`).join(' | ').padEnd(14);
    const text = original[start - 1].trim();
    say(`  ${String(start).padStart(4)}  ${check.kind.padEnd(13)}${verdict.padEnd(14)}${score} ${text.length > 78 ? `${text.slice(0, 77)}…` : text}`);
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      target: { type: 'string', default: '~/.claude/CLAUDE.md' },
      model: { type: 'string', default: 'claude-opus-5-6' },
      replay: { type: 'boolean' },
      'allow-external-import': { type: 'string', multiple: true },
      'allow-external-target': { type: 'boolean' },
      'show-rules': { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    process.stdout.write(HELP);
    return;
  }
  const target = path.resolve(expandHome(values.target));
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) throw new DryRunError(`target is not a file: ${target}`);
  // Before any read, also in a replay.
  assertTargetAllowed(target, values['allow-external-target'] === true);
  const bytes = fs.readFileSync(target);
  const hashBefore = sha256(bytes);

  say(bold('Safe Upgrade CLAUDE.md'));
  say(`  file   ${short(target)}  ${dim(`${countLines(bytes.toString('utf8'))} lines, ${bytes.length} bytes`)}`);
  say(`  model  ${values.model}`);
  say(`  mode   ${values.replay ? 'replay of the newest finished run, no model calls' : 'live run, dry: the file is not written'}`);

  section('1. UNIT TESTS');
  await unitTests();

  let wallSeconds;
  if (values.replay) {
    section('2. NEWEST FINISHED RUN');
  } else {
    section('2. LIVE RUN  archive, extract, run A and B, judge, apply');
    ({ wallSeconds } = await liveRun(target, values.model, [
      ...(values['allow-external-import'] ?? []).flatMap((file) => ['--allow-external-import', file]),
      ...(values['allow-external-target'] ? ['--allow-external-target'] : []),
    ]));
  }

  const runs = finishedRunsOf(target, hashBefore, values.model);
  if (runs.length === 0) throw new DryRunError('no finished run of this file yet; run without --replay first');
  const newest = runs.at(-1);
  if (values.replay) say(`    ${bold(newest.id)}`);

  showResult(newest, countLines(bytes.toString('utf8')), wallSeconds);
  const safe = showSafety(newest, target, hashBefore);
  showModel(newest);
  showOldFilePassRate(newest);
  showRepeatability(runs);
  if (values['show-rules']) showRules(newest);

  say();
  say(dim(`Everything is kept in ${short(archiveDir(newest.id))}`));
  const verify = IS_INSTALLED ? `npx -p ${PACKAGE_NAME} safe-upgrade-verify` : 'node bin/safe-upgrade-verify.js';
  say(dim(`The lines that would go, with their text:  ${verify} apply ${newest.id}`));
  if (newest.report.to_remove > 0) say(dim(`Test the shorter file as a whole:          ${verify} check-new ${newest.id}`));
  if (!safe) process.exitCode = 1;
}

main().catch((error) => {
  process.stderr.write(`\ndry-run: ${error.message}\n`);
  if (!(error instanceof DryRunError || error instanceof UsageError)) process.stderr.write(`${error.stack}\n`);
  process.exitCode = 1;
});
