---
name: safe-upgrade-verify
description: Write two tests for every testable rule of an archived CLAUDE.md (verification-list.json), run each test on the new model with the old file (A) and an empty file (B), judge drop or keep, and build the new CLAUDE.md from the kept rules. Used by the safe-upgrade-claude-md agent. Trigger - verification list, test CLAUDE.md rules, rule regression test.
---

# safe-upgrade-verify

| Command | Does | Output |
|---|---|---|
| `safe-upgrade-verify extract <archive_id>` | splits the archived file into rules; each rule a test can check gets two tests in different situations | `verification-list.json`, `extract-report.json` |
| `safe-upgrade-verify run <archive_id> --repeats 3` | runs every test prompt: A with the old file, B with an empty file, same new model | `runs/R.n/t{1,2}-{a,b}-<k>.txt`, `runs/answered-by.jsonl`, `runs/isolation-probe.json` |
| `safe-upgrade-verify judge <archive_id>` | scores each output, then writes `result` per test and per rule | `verification-list.json` (filled) |
| `safe-upgrade-verify apply <archive_id>` | compares with the other runs of the same file, lists the lines that would go and writes the candidate file; `--write` replaces the real file | `new/CLAUDE.md`, `upgrade-report.json` |
| `safe-upgrade-verify check-new <archive_id>` | runs every test that passed with the old file again, with the shorter file | `runs-new/`, `new-file-check.json` |

If the commands are not on the PATH, run them as `node <repo>/bin/safe-upgrade-verify.js`.

## What counts as a rule

A line, bullet or short paragraph that tells the model to do or not do something. Headings,
link-only lines and background that changes no behavior are not rules. They are listed in
`extract-report.json` as `not_a_rule`, so a human can check the split.

The rule text in `verification-list.json` is copied from the archive, never rewritten.

## Verdict

First each test gets a verdict:

| A (old file) | B (empty file) | Verdict |
|---|---|---|
| fails any repeat | any | `keep_bad_test`: the test cannot see the rule, so the rule stays and the test is flagged |
| passes all | passes all | `drop` |
| passes all | fails any | `keep` |

Then the rule, from its two tests:

| The two tests | Rule |
|---|---|
| both `drop` | `drop` |
| any `keep` | `keep` |
| otherwise, or fewer than two usable tests | `keep_bad_test` |
| kind `path_or_fact`, `safety` or `not_testable`: not tested | `keep_by_kind` |

`apply` then removes a dropped rule only when every other finished run of the same file on the
same model dropped it too. The rest are listed as `held_back` in `upgrade-report.json`.

`not_testable` is a rule that one text answer cannot show: how to work through a long task, what
to do across several turns, real tool calls. It stays.

## Which model answered

Every answer is logged with the model named in the API reply. `run`, `apply` and
`upgrade-report.json` (`answered_by`) show the count per model, and warn when it is not the
model that was asked for, for example behind a model router.

## How a test run is isolated

Each test is one headless `claude -p` call with no tools and no MCP servers, started in a
scratch folder in the system temp folder, with `--setting-sources project`. So the call
loads the `CLAUDE.md` of the scratch folder and nothing else: the user-level file is not
loaded, and the real target is never opened.

- A: the scratch folder's `CLAUDE.md` is the archived copy.
- B: the scratch folder's `CLAUDE.md` is empty.

Before any test runs, `run` proves this with a probe: a folder holding one made-up rule
must show that rule and name only files inside the scratch folder, and a folder with an
empty file must show nothing. If the probe fails, nothing is run.

## Rules

- `run` can be repeated. It only fills in outputs that are missing.
- `apply` without `--write` changes nothing outside the archive folder.
- `apply --write` refuses when the real file is no longer byte-identical to the archived copy.
- `apply --write` refuses until `check-new` has tested exactly this new file, and when a test
  failed in it. `--accept-failures` overrides the second, and only the user decides that.
- `apply --write` also refuses answers from another or an unknown model. `--accept-other-model`
  overrides that, and only the user decides it.
- `check-new` and `apply` stop when a finished run of the same file is stale or damaged. Finish
  it again. Add `--exclude-run <archive_id>` only when the user says so.
- One run is not enough to delete on. Run the flow two or three times, then read the list of
  dropped rules before writing.
