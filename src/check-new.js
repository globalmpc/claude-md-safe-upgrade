// check-new: test the shorter file as a whole before it replaces the old one.
// Rules are dropped one by one, but they leave together. This runs every test that the old
// file passes once more, with the new file loaded, for the removed and for the kept rules.
import fs from 'node:fs';
import path from 'node:path';
import { readManifest, sha256 } from './archive.js';
import { answersHash, apply, otherRuns, runsInputsHash, scoresHash, wholeFileOutputs, wholeFileTests } from './apply.js';
import { defaultConcurrency, mapPool } from './claude.js';
import { DEFAULT_JUDGE_MODEL, scoreOutputs } from './judge.js';
import { answerRecords, answeredBy, runJobs } from './run.js';
import { UsageError, archiveDir, withArchiveLock } from './store.js';
import { NEW_FILE_CHECK_NAME, parseSource, readList, writeJson } from './verification-list.js';

/** Answers are kept per version of the new file, so an older version never counts for a newer one. */
export async function checkNew({ archiveId, judgeModel = DEFAULT_JUDGE_MODEL, concurrency = defaultConcurrency(), excludedRuns = [], env = process.env }) {
  readManifest(archiveId, env);
  return withArchiveLock(archiveId, env, async () => {
    const { report } = apply({ archiveId, excludedRuns, env });
    const manifest = readManifest(archiveId, env);
    const list = readList(archiveId, env);
    const newText = fs.readFileSync(report.candidate);
    const newHash = sha256(newText);
    if (newHash === manifest.files[0].sha256) throw new UsageError('nothing would be removed, so there is no new file to test');

    const runsDir = path.join(archiveDir(archiveId, env), 'runs-new', newHash.slice(0, 12));
    const others = otherRuns(manifest, env, excludedRuns);
    const tests = wholeFileTests(list, others);
    const outputsOf = (entry) => wholeFileOutputs(entry, list.repeats);
    const recordOf = answerRecords(runsDir);
    const jobs = tests.flatMap((entry) => outputsOf(entry).map((output) => ({ prompt: entry.ruleTest.test_prompt, variant: 'a', output })))
      .filter(({ output, prompt }) => !recordOf(output, prompt));
    // New answers make the earlier result void, also when this check is then interrupted.
    if (jobs.length > 0) fs.rmSync(path.join(archiveDir(archiveId, env), NEW_FILE_CHECK_NAME), { force: true });
    const callsFailed = await runJobs({ manifest, jobs, runsDir, newText, concurrency, env });
    if (callsFailed.length > 0) throw new UsageError(`${callsFailed.length} model calls failed (${callsFailed[0].error}); run the same command again, finished answers are kept`);

    const removedLines = new Set(report.removed.flatMap((source) => {
      const { start, end } = parseSource(source);
      return Array.from({ length: end - start + 1 }, (_, index) => start + index);
    }));
    const passes = await mapPool(tests, concurrency, async (entry) => {
      const outputs = outputsOf(entry).map((name) => fs.readFileSync(path.join(runsDir, name), 'utf8'));
      return (await scoreOutputs({ ruleTest: entry.ruleTest, outputs, judgeModel, env })).filter(Boolean).length;
    });
    const scores = tests
      .map(({ id, source, testNumber, run }, index) => ({ id, source, run, test: testNumber, passed: passes[index], rule: removedLines.has(parseSource(source).start) ? 'removed' : 'kept' }));
    const failed = scores.filter((entry) => entry.passed < list.repeats);

    const result = {
      archive_id: archiveId,
      model: list.model,
      new_file_sha256: newHash,
      inputs_sha256: runsInputsHash(list, others),
      answers_sha256: answersHash(tests, list.repeats, runsDir),
      runs_tested: others.length + 1,
      removed_rules: report.removed.length,
      calls: jobs.length,
      repeats: list.repeats,
      tests: tests.length,
      scores,
      scores_sha256: scoresHash(scores),
      failed,
      answered_by: answeredBy(runsDir),
    };
    writeJson(path.join(archiveDir(archiveId, env), NEW_FILE_CHECK_NAME), result);
    return result;
  });
}
