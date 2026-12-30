#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { apply, recordTiming } from '../src/apply.js';
import { checkNew } from '../src/check-new.js';
import { extract } from '../src/extract.js';
import { DEFAULT_JUDGE_MODEL, judge } from '../src/judge.js';
import { IsolationError, isAskedModel, run } from '../src/run.js';
import { IntegrityError, UsageError } from '../src/store.js';

const HELP = `safe-upgrade-verify

Test the rules of an archived CLAUDE.md on a new model and remove only what it no longer needs.

Usage:
  safe-upgrade-verify extract <archive_id>   two tests per rule, written to verification-list.json
  safe-upgrade-verify run <archive_id>       run each test with the old file (A) and an empty file (B)
  safe-upgrade-verify judge <archive_id>     score the outputs, give each rule a verdict
  safe-upgrade-verify apply <archive_id>     show what would be removed; add --write to replace the file
  safe-upgrade-verify check-new <archive_id> test the shorter file as a whole; needed before --write

Flags:
  --repeats <n>         run: repeats per test and side (default 3)
  --concurrency <n>     extract, run, judge: model calls at once (default 16, fewer with little memory)
  --extract-model <id>  extract: model that writes the tests (default: the new model)
  --judge-model <id>    judge: model for yes/no questions (default ${DEFAULT_JUDGE_MODEL})
  --exclude-run <id>    apply, check-new: leave a stale or damaged run out (repeatable)
  --write               apply: replace the real file (only after the user said yes)
  --accept-failures     apply --write: write although check-new found failing tests
  --accept-other-model  apply --write: write although another or an unknown model answered
  --json                print the result as JSON
`;

function positiveInteger(value, name) {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw new UsageError(`--${name} must be a whole number of at least 1`);
  return number;
}

/** "384 answers from claude-opus-5-6", with a warning when that is not the model under test. */
function answeredLine(asked, counts) {
  const models = Object.entries(counts);
  if (models.length === 0) return 'answers: none, no rule was tested';
  const who = models.map(([model, count]) => `${count} from ${model}`).join(', ');
  const other = models.filter(([model]) => !isAskedModel(asked, model));
  const warning = other.length > 0 ? `\nWARNING: you asked for ${asked}, but another model answered. The verdicts are not about ${asked}.` : '';
  return `answers: ${who}${warning}`;
}

/** How many runs the removal list rests on, and what the other runs kept. */
function runsLine({ runs_compared: runs, held_back: heldBack }) {
  if (runs === 1) return 'based on 1 run. Each run writes new tests, so save a new archive and run again: a rule goes only when every run drops it.';
  return `based on ${runs} runs of this file. ${heldBack.length} more dropped by this run stay, because another run kept them.`;
}

function withoutUndefined(object) {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      repeats: { type: 'string' },
      concurrency: { type: 'string' },
      'extract-model': { type: 'string' },
      'judge-model': { type: 'string' },
      write: { type: 'boolean' },
      'exclude-run': { type: 'string', multiple: true },
      'accept-failures': { type: 'boolean' },
      'accept-other-model': { type: 'boolean' },
      json: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  const [command, archiveId] = positionals;
  if (values.help || !command) {
    process.stdout.write(HELP);
    return;
  }
  if (!archiveId) throw new UsageError(`usage: safe-upgrade-verify ${command} <archive_id>`);
  const concurrency = positiveInteger(values.concurrency, 'concurrency');
  const started = Date.now();
  let result;
  let text;

  if (command === 'extract') {
    result = await extract(withoutUndefined({ archiveId, model: values['extract-model'], concurrency }));
    const kinds = Object.entries(result.by_kind).filter(([, count]) => count > 0).map(([kind, count]) => `${count} ${kind}`).join(', ');
    text = `${result.rules} rules in ${result.file} (${kinds}). ${result.not_a_rule.length} other lines are not rules; ${result.unrunnable.length} tests cannot run as written.`;
  } else if (command === 'run') {
    result = await run(withoutUndefined({ archiveId, repeats: positiveInteger(values.repeats, 'repeats'), concurrency }));
    text = `${result.calls} model calls for ${result.tested_rules} tested rules, ${result.failed.length} failed. Isolation probe passed.\n${answeredLine(result.model, result.answered_by)}`;
    if (result.failed.length > 0) process.exitCode = 1;
  } else if (command === 'judge') {
    result = await judge(withoutUndefined({ archiveId, judgeModel: values['judge-model'], concurrency }));
    text = `${result.rules} rules: ${result.drop} drop, ${result.keep} keep, ${result.keep_bad_test} keep (bad test), ${result.keep_by_kind} keep (by kind).`;
  } else if (command === 'check-new') {
    result = await checkNew(withoutUndefined({ archiveId, judgeModel: values['judge-model'], concurrency, excludedRuns: values['exclude-run'] }));
    const failures = result.failed.map((entry) => `  ${entry.source} (rule ${entry.rule}): run ${entry.run}, test ${entry.test} passes ${entry.passed} of ${result.repeats}`);
    text = [`new file without ${result.removed_rules} rules: ${result.tests - result.failed.length} of ${result.tests} tests still pass, ${result.failed.length} fail.`, ...failures, answeredLine(result.model, result.answered_by)].join('\n');
    if (result.failed.length > 0) process.exitCode = 1;
  } else if (command === 'apply') {
    const applied = apply({ archiveId, excludedRuns: values['exclude-run'], write: values.write === true, acceptFailures: values['accept-failures'] === true, acceptOtherModel: values['accept-other-model'] === true });
    result = applied.report;
    text = `${applied.removal_listing || '(nothing to remove)'}\n\n${result.one_line}\n${runsLine(result)}\n${answeredLine(result.model, result.answered_by)}\ncandidate: ${result.candidate}\nrollback:  ${result.rollback}`;
  } else {
    throw new UsageError(`unknown command: ${command}`);
  }

  if (!['apply', 'check-new'].includes(command)) recordTiming({ archiveId, step: command, elapsedMs: Date.now() - started, addToEarlier: command === 'run' });
  process.stdout.write(values.json ? `${JSON.stringify(result, null, 2)}\n` : `${text}\n(${Math.round((Date.now() - started) / 100) / 10} s)\n`);
}

main().catch((error) => {
  process.stderr.write(`safe-upgrade-verify: ${error.message}\n`);
  const expected = error instanceof UsageError || error instanceof IntegrityError || error instanceof IsolationError;
  process.exitCode = error instanceof UsageError ? 2 : 1;
  if (!expected) process.stderr.write(`${error.stack}\n`);
});
