// apply: build the new file from the kept rules, show what goes, write only when told to.
import fs from 'node:fs';
import path from 'node:path';
import { archivedPath, archivesWithoutManifest, list as listArchives, readManifest, sha256, verifyArchive } from './archive.js';
import { collectImports } from './imports.js';
import { areVerdictsConsistent, assertSourcesMatch, countVerdicts, judgeInputsHash } from './judge.js';
import { splitLines, splitLinesWithEol } from './lines.js';
import { answerRecords, answeredBy, isAskedModel, outputName, runsDirOf } from './run.js';
import { IntegrityError, UsageError, archiveDir, assertSameDestination, replaceFile, withArchiveLocks, withTargetLocks } from './store.js';
import {
  JUDGED_NAME, LIST_VERSION, NEW_FILE_CHECK_NAME, TESTS_PER_RULE, inputsHash, isKeptByKind, listPath, parseSource, readList, sourceErrors,
  testProblem, writeJson,
} from './verification-list.js';

export const REPORT_NAME = 'upgrade-report.json';
export const TIMINGS_NAME = 'timings.json';
/**
 * The original text without the dropped rules. Kept lines are untouched and stay in order.
 * A heading stays even when nothing is left under it: it can be an instruction no test covered.
 * A blank line is removed only where a removal would otherwise leave two in a row.
 */
export function buildNewText(originalText, droppedRanges) {
  if (droppedRanges.length === 0) return { text: originalText, removedLines: [] };
  const lines = splitLinesWithEol(originalText);

  const dropped = new Set();
  for (const { start, end } of droppedRanges) {
    for (let line = start; line <= end; line += 1) dropped.add(line);
  }

  const kept = [];
  let removedSinceLastKept = false;
  lines.forEach((entry, index) => {
    if (dropped.has(index + 1)) {
      removedSinceLastKept = true;
      return;
    }
    const doubledBlank = entry.text.trim() === '' && removedSinceLastKept && (kept.length === 0 || kept.at(-1).text.trim() === '');
    if (!doubledBlank) kept.push(entry);
    removedSinceLastKept = false;
  });
  while (kept.length > 0 && kept.at(-1).text.trim() === '' && removedSinceLastKept) kept.pop();

  const text = kept.map((entry) => entry.text + entry.eol).join('');
  return { text, removedLines: [...dropped].sort((a, b) => a - b) };
}

function isJudged(list, env) {
  return areVerdictsConsistent(list)
    && list.judged_inputs_sha256 === judgeInputsHash(list, runsDirOf(list.archive_id, env));
}

function wasJudged(list) {
  return Boolean(list.judged_once || list.judged_inputs_sha256 || list.checks.some((check) => check.result?.verdict));
}

function isFinishedArchive(archiveId, env) {
  return [JUDGED_NAME, REPORT_NAME].some((name) => fs.existsSync(path.join(archiveDir(archiveId, env), name)));
}

/** 'unfinished' runs say nothing; 'stale' ones finished once and no longer hold up. */
function readOtherRun(other, manifest, env) {
  const isMarked = fs.existsSync(path.join(archiveDir(other.archive_id, env), JUDGED_NAME));
  const isFinished = isFinishedArchive(other.archive_id, env);
  const file = listPath(other.archive_id, env);
  if (!fs.existsSync(file)) return { state: isFinished ? 'stale' : 'unfinished' };
  try {
    // Lists of the one-test version cannot be compared and were never marked.
    if (!isMarked && JSON.parse(fs.readFileSync(file, 'utf8')).version !== LIST_VERSION) return { state: 'unfinished' };
    const list = readList(other.archive_id, env);
    if (!isFinished && !wasJudged(list)) return { state: 'unfinished' };
    const [target] = manifest.files;
    const isSound = !other.is_mismatched && isJudged(list, env)
      && sourceErrors(list, target.archived_as, fs.readFileSync(archivedPath(manifest, target, env), 'utf8')).length === 0;
    return isSound ? { state: 'judged', list } : { state: 'stale' };
  } catch {
    return { state: 'stale' };
  }
}

/**
 * The judged lists of all other runs of the same file content on the same target and model.
 * A finished run that no longer holds up may have kept a rule, so it blocks until it is
 * repaired or left out by name. A damaged manifest no longer says which file it was about.
 */
export function otherRuns(manifest, env = process.env, excludedRuns = []) {
  const runs = listArchives({ env })
    .filter((other) => other.archive_id !== manifest.archive_id
      && (other.is_mismatched
        || (other.target === manifest.target && other.model === manifest.model && other.files[0].sha256 === manifest.files[0].sha256)))
    .map((other) => ({ id: other.archive_id, ...readOtherRun(other, manifest, env) }))
    // A finished run without its manifest no longer says which file it was about.
    .concat(archivesWithoutManifest(env)
      .filter((id) => id !== manifest.archive_id && isFinishedArchive(id, env))
      .map((id) => ({ id, state: 'stale' })));
  const healthy = runs.filter((run) => run.state === 'judged' && excludedRuns.includes(run.id)).map((run) => run.id);
  if (healthy.length > 0) {
    throw new UsageError(`--exclude-run is only for stale or damaged runs; these are sound and count: ${healthy.join(', ')}`);
  }
  const considered = runs.filter((run) => !excludedRuns.includes(run.id));
  const stale = considered.filter((run) => run.state === 'stale').map((run) => run.id);
  if (stale.length > 0) {
    throw new UsageError(`these finished runs are stale or damaged: ${stale.join(', ')}. Finish run and judge on them, or leave one out with --exclude-run <archive_id>`);
  }
  return considered.filter((run) => run.state === 'judged').map((run) => run.list);
}

/** Every test that passed with the old file, in this run and in the runs compared with it. */
export function wholeFileTests(list, others) {
  return [list, ...others].flatMap((run) => run.checks.flatMap((check) => check.tests
    .map((ruleTest, index) => ({
      id: check.id,
      source: check.source,
      testNumber: index + 1,
      ruleTest,
      run: run.archive_id,
      folder: run === list ? '' : `from-${run.archive_id}`,
    }))
    .filter(({ ruleTest }) => ruleTest.result.a_pass === run.repeats)));
}

export function wholeFileOutputs({ id, testNumber, folder }, repeats) {
  return Array.from({ length: repeats }, (_, index) => path.join(folder, outputName({ id, testNumber, variant: 'new', repeat: index + 1 })));
}

/** Names the very answers a whole-file check scored, and who wrote them. */
export function answersHash(tests, repeats, runsDir) {
  const recordOf = answerRecords(runsDir);
  const answers = tests.flatMap((entry) => wholeFileOutputs(entry, repeats).map((output) => {
    const record = recordOf(output, entry.ruleTest.test_prompt);
    return [output, record?.answer_sha256 ?? null, record?.model ?? null];
  }));
  return sha256(Buffer.from(JSON.stringify(answers)));
}

export function runsInputsHash(list, others) {
  return sha256(Buffer.from(JSON.stringify([list, ...others].map((run) => [run.archive_id, inputsHash(run)]))));
}

function linesOf(check) {
  const { start, end } = parseSource(check.source);
  return Array.from({ length: end - start + 1 }, (_, index) => start + index);
}

/**
 * Splits this run's drops. Every run writes new tests, so another run can catch what this one
 * missed: a rule goes only when every other run dropped all of its lines too.
 */
export function splitDrops(list, others) {
  const dropsOf = (entry) => entry.checks.filter((check) => check.result.verdict === 'drop');
  const droppedElsewhere = others.map((other) => new Set(dropsOf(other).flatMap(linesOf)));
  const isDroppedByAll = (check) => droppedElsewhere.every((lines) => linesOf(check).every((line) => lines.has(line)));
  const drops = dropsOf(list);
  return { removed: drops.filter(isDroppedByAll), heldBack: drops.filter((check) => !isDroppedByAll(check)) };
}

function removalListing(removed, originalLines, removedLines) {
  const ruleByLine = new Map();
  for (const check of removed) {
    const { start, end } = parseSource(check.source);
    for (let line = start; line <= end; line += 1) ruleByLine.set(line, check.id);
  }
  return removedLines
    .map((line) => `- ${String(line).padStart(4)}  ${(ruleByLine.get(line) ?? 'blank').padEnd(7)} ${originalLines[line - 1]}`)
    .join('\n');
}

function readTimings(archiveId, env) {
  const file = path.join(archiveDir(archiveId, env), TIMINGS_NAME);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
}

/** Notes how long a step took. A resumed run adds to the time already spent on it. */
export function recordTiming({ archiveId, step, elapsedMs, addToEarlier = false, env = process.env }) {
  const timings = readTimings(archiveId, env);
  const earlier = addToEarlier ? timings[step]?.seconds ?? 0 : 0;
  timings[step] = { seconds: Math.round((earlier + elapsedMs / 1000) * 10) / 10, finished_utc: new Date().toISOString() };
  writeJson(path.join(archiveDir(archiveId, env), TIMINGS_NAME), timings);
}

/** The new file as a whole must have been tested, in exactly the version that is written. */
function assertNewFileChecked({ dir, archiveId, list, others, newText, acceptFailures }) {
  const file = path.join(dir, NEW_FILE_CHECK_NAME);
  const check = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  const isCurrent = check?.new_file_sha256 === sha256(Buffer.from(newText))
    && check.inputs_sha256 === runsInputsHash(list, others)
    && hasEveryScore(check, wholeFileTests(list, others), list.repeats)
    && check.answers_sha256 === answersHash(wholeFileTests(list, others), list.repeats, path.join(dir, 'runs-new', check.new_file_sha256.slice(0, 12)));
  if (!isCurrent) {
    throw new UsageError(`this version of the new file has not been tested as a whole; run: safe-upgrade-verify check-new ${archiveId}`);
  }
  // The failures are worked out here from the scores, not read from the file.
  const failed = check.scores.filter((entry) => entry.passed < list.repeats);
  if (failed.length > 0 && !acceptFailures) {
    const sources = [...new Set(failed.map((entry) => entry.source))].join(', ');
    throw new UsageError(`with the new file the model fails tests it passed with the old one (${sources}); read the answers in runs-new, then add --accept-failures to write anyway`);
  }
}

/** One score for every test the check had to run, unchanged since it was written. */
function hasEveryScore(check, tests, repeats) {
  return Array.isArray(check.scores) && check.scores_sha256 === scoresHash(check.scores) && check.scores.length === tests.length
    && tests.every((entry, index) => {
      const score = check.scores[index];
      return score.run === entry.run && score.id === entry.id && score.test === entry.testNumber
        && score.source === entry.source && Number.isInteger(score.passed) && score.passed >= 0 && score.passed <= repeats;
    });
}

export function scoresHash(scores) {
  return sha256(Buffer.from(JSON.stringify(scores)));
}

function isAllFromAskedModel(asked, counts) {
  const models = Object.keys(counts ?? {});
  return models.length > 0 && models.every((model) => isAskedModel(asked, model));
}

/** A verdict is only about the model that wrote the answers, in every run it rests on. */
function assertAskedModelAnswered({ dir, list, others, env, acceptOtherModel }) {
  for (const run of [list, ...others]) {
    const recordOf = answerRecords(runsDirOf(run.archive_id, env));
    for (const check of run.checks) {
      if (isKeptByKind(check)) continue;
      check.tests.forEach((ruleTest, index) => {
        if (testProblem(ruleTest)) return;
        for (const variant of ['a', 'b']) {
          for (let repeat = 1; repeat <= run.repeats; repeat += 1) {
            const name = outputName({ id: check.id, testNumber: index + 1, variant, repeat });
            const record = recordOf(name, ruleTest.test_prompt);
            if (!record) {
              throw new UsageError(`incomplete evidence for ${run.archive_id} (${name} is missing or stale); run and judge again`);
            }
            if (!acceptOtherModel && !isAskedModel(list.model, record.model)) {
              throw new UsageError(`another or an unknown model answered some tests, so they are not evidence about ${list.model}; add --accept-other-model to write anyway`);
            }
          }
        }
      });
    }
  }
  const check = JSON.parse(fs.readFileSync(path.join(dir, NEW_FILE_CHECK_NAME), 'utf8'));
  const newRunsDir = path.join(dir, 'runs-new', check.new_file_sha256.slice(0, 12));
  const newRecordOf = answerRecords(newRunsDir);
  for (const entry of wholeFileTests(list, others)) {
    for (const name of wholeFileOutputs(entry, list.repeats)) {
      const record = newRecordOf(name, entry.ruleTest.test_prompt);
      if (!record) {
        throw new UsageError(`incomplete whole-file check evidence (${name} is missing or stale); run check-new again`);
      }
      if (!acceptOtherModel && !isAskedModel(list.model, record.model)) {
        throw new UsageError(`another or an unknown model answered some tests, so they are not evidence about ${list.model}; add --accept-other-model to write anyway`);
      }
    }
  }
}

/** A file named by an @import can appear later. It would take effect without ever being tested. */
function assertSameImports(manifest) {
  const recorded = new Set(manifest.files.slice(1).map((file) => path.resolve(file.path)));
  const approved = new Set(manifest.files.map((file) => file.real_path ?? file.path));
  const { imports, unauthorized } = collectImports(manifest.target, { isApproved: (filePath) => approved.has(filePath) });
  const added = [...imports.filter((filePath) => !recorded.has(filePath)), ...unauthorized];
  if (added.length > 0) {
    throw new IntegrityError(`${manifest.target} now imports files that were not archived: ${added.join(', ')}; save a new archive and run again`);
  }
}

/**
 * A write holds the lock of every archive of this target, so no run or judge changes the
 * evidence between the checks and the replacement.
 */
export function apply(options) {
  const { archiveId, write = false, env = process.env } = options;
  if (!write) return buildAndApply(options);
  const { target } = readManifest(archiveId, env);
  const related = listArchives({ env }).filter((other) => other.target === target).map((other) => other.archive_id);
  return withArchiveLocks([archiveId, ...related], env, () => buildAndApply(options));
}

/**
 * Writes the candidate file and upgrade-report.json into the archive folder.
 * With write = true it also replaces the real target, but only if the new file was tested as a
 * whole and the target is still byte-identical to the archived copy.
 */
function buildAndApply({ archiveId, write = false, acceptFailures = false, acceptOtherModel = false, excludedRuns = [], env = process.env }) {
  const manifest = readManifest(archiveId, env);
  verifyArchive(manifest, env);
  const list = readList(archiveId, env);
  const unjudged = list.checks.filter((check) => !check.result?.verdict).map((check) => check.id);
  if (unjudged.length > 0) throw new UsageError(`no verdict yet for ${unjudged.join(', ')}; run judge first`);
  assertSourcesMatch(list, manifest, env);
  if (!isJudged(list, env)) throw new UsageError('verdicts are stale (tests or answers changed after judge); run judge again');

  const dir = archiveDir(archiveId, env);
  const target = manifest.files[0];
  const originalBytes = fs.readFileSync(archivedPath(manifest, target, env));
  const originalText = originalBytes.toString('utf8');
  const others = otherRuns(manifest, env, excludedRuns);
  const { removed, heldBack } = splitDrops(list, others);
  // Editing text would replace bytes that are not UTF-8, also on lines that stay.
  if (removed.length > 0 && !Buffer.from(originalText).equals(originalBytes)) {
    throw new UsageError(`${target.path} is not valid UTF-8, so rules cannot be removed without changing other bytes; save it as UTF-8 first`);
  }
  const { text: newText, removedLines } = buildNewText(originalText, removed.map((check) => parseSource(check.source)));
  const newBytes = removed.length === 0 ? originalBytes : Buffer.from(newText);

  const candidate = path.join(dir, 'new', target.archived_as);
  fs.mkdirSync(path.dirname(candidate), { recursive: true });
  fs.writeFileSync(candidate, newBytes);

  const written = write && removed.length > 0;
  if (written) {
    assertNewFileChecked({ dir, archiveId, list, others, newText, acceptFailures });
    assertAskedModelAnswered({ dir, list, others, env, acceptOtherModel });
    for (const file of manifest.files) {
      assertSameDestination(file);
      const current = fs.existsSync(file.path) ? sha256(fs.readFileSync(file.path)) : 'missing';
      if (current !== file.sha256) {
        throw new IntegrityError(`${file.path} changed since it was archived (${current}); save a new archive and run again`);
      }
    }
    assertSameImports(manifest);
    const destination = target.real_path ?? target.path;
    withTargetLocks([destination], env, () => replaceFile(target.path, newBytes, target.mode, destination, target.sha256));
    if (sha256(fs.readFileSync(target.path)) !== sha256(newBytes)) {
      throw new IntegrityError(`${target.path} does not match the candidate after writing; restore with: safe-upgrade-archive restore ${archiveId}`);
    }
  }

  const counts = countVerdicts(list);
  const timings = readTimings(archiveId, env);
  const models = answeredBy(runsDirOf(archiveId, env));
  const report = {
    archive_id: archiveId,
    model: list.model,
    answered_by: models,
    answered_by_asked_model: isAllFromAskedModel(list.model, models),
    tests_per_rule: TESTS_PER_RULE,
    target: target.path,
    rules: list.checks.length,
    ...counts,
    runs_compared: others.length + 1,
    held_back: heldBack.map((check) => check.source),
    to_remove: removed.length,
    removed: removed.map((check) => check.source),
    lines_before: splitLines(originalText).length,
    lines_removed: removedLines.length,
    bytes_before: target.bytes,
    bytes_after: newBytes.length,
    written,
    candidate,
    rollback: `safe-upgrade-archive restore ${archiveId}`,
    timings,
    seconds_total: Math.round(Object.values(timings).reduce((sum, step) => sum + step.seconds, 0) * 10) / 10,
    one_line: `${list.checks.length} rules: ${removed.length} drop, ${list.checks.length - removed.length} keep. Safe upgrade to ${list.model} ${written ? 'complete' : 'ready, not written yet'}.`,
  };
  writeJson(path.join(dir, REPORT_NAME), report);
  return { report, removal_listing: removalListing(removed, splitLines(originalText), removedLines) };
}
