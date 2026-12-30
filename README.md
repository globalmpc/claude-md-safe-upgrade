<p align="center"><img src="docs/img/hero.png" alt="Safe Upgrade CLAUDE.md: move your CLAUDE.md to a new model without losing a rule you still need. Rules a test can check run on the new model, with your file and with an empty file. The rest are kept. About 3 minutes per run on a 186-line file, two tests per rule, no writes to your file in tests, rollback in one command." width="100%" /></p>

**claude-md-safe-upgrade tests the rules of your `CLAUDE.md` on a new Claude model, with your file and with an empty file, and shows you which rules the model no longer needs.** Rules a test cannot check are kept. A rule goes only when every run drops it. Nothing is written until you say yes, and one command puts the old file back byte for byte.

[The problem](#the-problem-and-the-answer) · [What it helps you solve](#what-it-helps-you-solve) · [How it works](#how-it-works) · [Run a dry run](#run-a-dry-run) · [Cross-test on your own file](#cross-test-on-your-own-file) · [Findings](#findings) · [Install](#install) · [Use](#use) · [Limits](#limits) · [Repository map](#repository-map)

## The problem and the answer

| The problem | What this tool does | The proof |
| --- | --- | --- |
| A new model already does many things your old rules forced. Those rules cost tokens and can work against the model, but you cannot tell which ones by reading them. | Each rule that a test can check gets two different tests. The new model answers each one 3 times with your file and 3 times with an empty file. A rule can go when the model passes both without it. | Five full runs on a 186-line file with `claude-opus-5-6` took 170 to 310 s. See [Findings](#findings). |
| One lucky answer can make a rule look unneeded. | Every run writes new tests, and a rule goes only when every run of the same file drops it. | One run dropped 5 to 18 rules. All five together dropped none. See [finding 3](#3-one-run-is-not-enough-to-delete-on). |
| Rules that look unneeded one by one can matter together. | `check-new` runs the tests again with the shorter file, and `--write` is refused when one fails. | It caught 4 failing tests on its first real file. See [finding 7](#7-rules-can-matter-together). |
| If you delete rules by guess, a habit you liked breaks, and you find out later in real work. | A rule the model fails without is kept. Paths, facts, safety rules and rules that one answer cannot test are kept. You read every line that would go before anything is written. | The [verdict table test](test/verify.test.js) and a [dry run](#run-a-dry-run). |
| Testing on your live file would change every session you have open. | Tests run in a scratch folder that loads only its own `CLAUDE.md`. A probe proves that before every run, and the file is archived with a sha256 first. | The probe passed and the sha256 of the real file was unchanged in all five runs. [Restore tests](test/archive.test.js) cover the rollback. |

<img src="docs/img/without-and-with.gif" alt="The same three rules and the same new model, without the tool and with it. Without it, two rules are deleted by guess, and a week later the reports come back in English with nothing to say which deletion caused it. With it, each rule gets two tests in each of two runs. Run 1 drops the rule about leading with the result, run 2 keeps it, so it stays. Both runs keep the Korean rule. The rule about a Keychain entry is a fact and is kept without a test." width="100%" />

The rules in this picture are from a small example file. The verdicts on the right are from two real runs of that file. The left side is an illustration.

## What it helps you solve

<img src="docs/img/applications.png" alt="Six applications with their status: test your rules in minutes, test without touching your real file, undo in one command, and not lose a rule to a lucky test (all tested); keep what a model cannot know (built); AGENTS.md for Codex (next)." width="100%" />

| Application | Status | Start here |
| --- | --- | --- |
| Test your rules in minutes | Tested | [Run a dry run](#run-a-dry-run) |
| Test without touching your real file | Tested | [How a test run is isolated](#how-a-test-run-is-isolated) |
| Undo in one command | Tested | [Use](#use) |
| Keep what a model cannot know | Built | [Verdicts](#verdicts) |
| Not lose a rule to a lucky test | Tested | [Finding 3](#3-one-run-is-not-enough-to-delete-on) |
| Test the shorter file as a whole | Tested | [Finding 7](#7-rules-can-matter-together) |
| See which model really answered | Tested | [Which model answered](#which-model-answered) |
| `AGENTS.md` for Codex | Next | [Limits](#limits) |

**Tested** means an automated test or a measured run shows it. **Built** means it is in the code but not proven on its own. **Next** means it is not built yet.

## How it works

<img src="docs/img/how-it-works.png" alt="Five steps: archive the file and its imports with a sha256 for each, extract two tests per rule, run each test on the new model in a scratch folder with no tools (A is your archived file, B is an empty file, 3 repeats per side, a probe runs first), judge the answers (B passes both tests: drop, B fails one: keep), and check, then apply: only rules that every run drops go, the shorter file is tested as a whole, then you say yes. Paths, facts, safety rules and rules one answer cannot test are kept without a test." width="100%" />

1. **Archive.** `safe-upgrade-archive save` copies `CLAUDE.md` and its `@imports` into `~/.safe-upgrade-claude-md/archive/<date>-<model>/` with a sha256 manifest. Nothing in the store is ever deleted.
2. **Extract.** A model points at the line ranges that are rules and writes two tests for each one that a test can check: an ordinary request, and a request on another topic that tempts the model to break the rule. Each test has a regex or a yes/no question to judge the answer. The rule text itself is copied from the archive by code.
3. **Isolate.** Before any test, two probe calls prove that a test run sees only the `CLAUDE.md` of its scratch folder. If a probe fails, nothing is run.
4. **Run A and B.** Each test goes to the new model 3 times with your archived file (A) and 3 times with an empty file (B), up to 16 calls at once, with no tools. Every raw answer is kept, with the name of the model that wrote it.
5. **Judge.** A regex scores the answer where one fits. Otherwise a second model answers the yes/no question. The scores give each rule a [verdict](#verdicts).
6. **Compare runs.** `safe-upgrade-verify apply` is a dry run: it compares this run with your other runs of the same file on the same model, builds the new file in the archive folder and lists the lines that every run drops.
7. **Test the shorter file.** Rules are judged one by one, but they leave together. `safe-upgrade-verify check-new` runs every test that passed with the old file once more, with the shorter file. It covers the rules that go and the rules that stay.
8. **Write.** `apply --write` replaces your file, and only if step 7 tested exactly this version, no test failed, and your file is still byte-identical to the archived copy.
9. **Undo.** `safe-upgrade-archive restore` puts the same bytes back, and archives the current file first so the restore can be undone too.

The animation walks through the same steps with the example file.

<img src="docs/img/how-it-works.gif" alt="The eight steps in order: copy the file before anything else, one rule gets two tests, prove the tests cannot see your real file, ask the new model with and without the rule, score every answer, run it again and compare the verdicts, see what would go before it goes, and test the shorter file, write when you say yes or undo in one command." width="100%" />

## Run a dry run

Needs Node 20 or later and a signed-in [Claude Code](https://claude.com/claude-code) CLI (`claude` on the PATH).

```sh
npx @globalmpc/claude-md-safe-upgrade                              # live run on ~/.claude/CLAUDE.md, 3 to 5 minutes
npx @globalmpc/claude-md-safe-upgrade --target path/to/CLAUDE.md
npx @globalmpc/claude-md-safe-upgrade --replay                     # no model calls: show the newest finished run again
```

**Is your `CLAUDE.md` a link to a file outside its folder,** for example in a dotfiles folder? The tool stops and names that file, because its contents would be sent to the model. If that is the file you mean, add `--allow-external-target`.

One command runs the whole flow, without writing your file. In a clone of this repository, `npm run dry-run` does the same and runs the unit tests first. It prints the counts, the time against a 5 minute target, the isolation probe, the sha256 of your file before and after, which model answered, and which rules every run of the same file drops. Run it two or three times: each run writes new tests, and the list to remove gets shorter and safer. Your file is not written. Rule text is not printed unless you add `--show-rules`. A file with 56 rules, 15 of them testable, took 180 model calls for the tests, plus the calls that write and judge them. They run on your Claude Code login.

![Output of one real dry run on a 186-line CLAUDE.md. 33 unit tests pass. 56 rules found, 41 kept without a test, 15 tested with 180 model calls, 5 drop, 8 keep, 2 keep because of a bad test. No rule would be removed, because no rule was dropped by all five runs of this file. Extract, run and judge took 169.5 seconds. The isolation probe passed and the sha256 of the real file is the same before the run, after it and in the archive. All 180 answers came from claude-opus-5-6. 27 of 30 tests pass 3 of 3 with the old file.](docs/img/dry-run.png)

## Cross-test on your own file

The findings below come from one person's file. To add yours, you need about 20 minutes, Node 20 or later and a signed-in Claude Code CLI.

1. **Run it.** `npx @globalmpc/claude-md-safe-upgrade` runs the whole flow on your own `~/.claude/CLAUDE.md` (add `--target path/to/CLAUDE.md` for another file). It takes 3 to 5 minutes per run on your Claude Code login. Run it two or three times. Nothing is written to your file.
2. **Read the drops.** The last line of the output names the command that lists every line that would go. Count the drops you disagree with: rules you know the new model still needs.
3. **Report back.** Open an issue with the printed report and that count. The report holds counts, times and line numbers, and no rule text. Do not send the archive folder, because it holds your rules.
4. **Do not write after one run.** [Finding 3](#3-one-run-is-not-enough-to-delete-on) explains why.

## Findings

**The short answer: on this real file, nothing should go yet.** Single runs suggested removing 5 to 18 rules. After five runs, no rule was dropped every time.

One person, one real user-level `CLAUDE.md` (186 lines), new model `claude-opus-5-6`. Each run wrote its tests from scratch. Runs 1 to 4 used a build from before the first release, on 25 Dec 2026. Run 5 used version 0.0.1 on 29 Dec 2026, which also keeps the rules that one answer cannot test. The picture shows runs 1 to 4.

<img src="docs/img/findings.png" alt="Four full runs on one real CLAUDE.md. A full run took 260 to 310 seconds, and two of four were over the 300 second target. 0 bytes changed in the real file. 4 of 29 rules were dropped by every run. A bar chart shows run 1 at 310 seconds, run 2 at 306, run 3 at 260 and run 4 at 268. A grid shows the verdict of each of the 29 rules in each run: only the rules at lines 20, 38, 116 and 128 were drop every time, and 18 rules were dropped by some runs and kept by others." width="100%" />

| | Run 1 | Run 2 | Run 3 | Run 4 | Run 5 (0.0.1) |
| --- | --- | --- | --- | --- | --- |
| Rules found | 55 | 55 | 56 | 54 | 56 |
| Kept by kind, not tested | 25 | 25 | 25 | 24 | 41 |
| Tested | 30 | 30 | 31 | 30 | 15 |
| Model calls for the tests | 360, 0 failed | 360, 0 failed | 372, 0 failed | 360, 0 failed | 180, 0 failed |
| Tests that pass with the old file 3 of 3 | 54 of 60 | 50 of 60 | 56 of 62 | 52 of 60 | 27 of 30 |
| Drop | 10 | 18 | 18 | 12 | 5 |
| Keep | 17 | 6 | 7 | 12 | 8 |
| Keep, bad test | 3 | 6 | 6 | 6 | 2 |
| Time: extract + run + judge | 94 + 201 + 15 = 310 s | 110 + 174 + 22 = 306 s | 82 + 160 + 18 = 260 s | 85 + 167 + 16 = 268 s | 57 + 98 + 15 = 170 s |
| Real file after the run | sha256 unchanged | sha256 unchanged | sha256 unchanged | sha256 unchanged | sha256 unchanged |

### 1. A full run takes 3 to 5 minutes

Runs 1 to 4 took 260 to 310 seconds, and two of them were a few seconds over the 5 minute target. Run 5 took 170 seconds, because it tests 15 rules instead of 30. `check-new` adds about a minute: 81 calls in 63 seconds on this file.

### 2. The tests cannot see the real file

Every run starts with the isolation probe, and it passed each time: with one made-up rule in the scratch folder the model named only that file and showed the rule's token, and with an empty file it answered `NONE`. The sha256 of the real file was the same before each run, after it, and in the archive.

### 3. One run is not enough to delete on

An early build wrote one test per rule. Four runs of it on the same file dropped 23 to 28 rules each and disagreed about 12 of 29. A second person ran it six times on their own file: 11 of 13 tested rules changed verdict, no rule was dropped in all six runs, and they disagreed with all 8 rules it had suggested to drop. A third person ran it three times on a file with brand, messaging and coding rules: 11 of 19 rules changed verdict, and they would have removed none of the suggested ones.

**A second test catches many false drops.** The second test is a request that tempts the model to break the rule. In runs 1 to 4 the first test alone would have dropped 24, 25, 30 and 26 rules. With both tests it was 10, 18, 18 and 12.

**It does not make two runs agree.** In runs 1 to 4, 18 of 29 rules were dropped by some runs and kept by others. That is more than before, because the harder test finds a failure in one run and not in the next. So `apply` compares every run of the same file, and removes only what all of them drop.

**The list shrank to nothing.** It held 6 rules after three runs, 4 after four and none after five. Each run can only take rules off it. In run 5, three of the last 4 were marked `not_testable`, and one had a test that failed even with the old file.

### 4. A test can give the answer away

In an early run a rule that says to read a task file when a session starts in a folder that has one was dropped. The test prompt had told the model that the task file exists, and that fact is what the rule supplies. The model passed without the rule because the test had done the rule's job.

The extractor's instructions were changed: a private convention is a fact even when it is written as an instruction, and a test prompt must not state a fact that only the rule supplies.

### 5. Between 8 and 9 tests in 10 can see their rule

A test is useful only if the model passes it with the old file. That held for 54 of 60, 50 of 60, 56 of 62, 52 of 60 and 27 of 30 tests (90%, 83%, 90%, 87% and 90%), against a target of 90%. When a test fails even with the old file, the rule stays, so a bad test costs a missed removal and not a lost rule.

### 6. Which rules are kept by kind depends on a model

A model decides the kind of each rule, and rules of kind `path_or_fact`, `safety` and `not_testable` are kept without a test. In runs 1 to 4, 6 of 56 rules got a different kind in at least one run, and one of them moved between a tested and an untested kind. A rule that moves into an untested kind is kept, which is the safe side, but it also changes how many rules are tested.

### 7. Rules can matter together

Run 5 alone would have removed 5 rules. We tested that shorter file with `check-new`, as if run 5 were the only run. 23 of 27 tests still passed and 4 failed. Two of the failing tests belong to a rule that would have been removed. The other two belong to a rule that **stays** in the file: the model passed its first test 3 of 3 times with the old file and 0 of 3 times with the shorter one.

Judging rules one by one cannot show that. This is why `apply --write` is refused until the shorter file has been tested. We did not check whether a second try would fail the same tests.

### Not measured yet

- A day of real work on the new file.
- Other people's files with this version, and a file with `@imports`.
- A file where rules are really removed, and whether the model then does better.
- How often the yes/no judge agrees with a human.
- Whether a human finds the same rules in a file as the extractor does.
- Restore on a real file. It is covered by automated tests (CRLF, bytes that are not text, a symlinked target, imports, a deleted file).

## Install

Needs Node 20 or later and a signed-in [Claude Code](https://claude.com/claude-code) CLI (`claude` on the PATH). No other dependencies.

A dry run needs no install: `npx @globalmpc/claude-md-safe-upgrade`. For the single steps under [Use](#use), install the commands:

```sh
npm install -g @globalmpc/claude-md-safe-upgrade   # puts safe-upgrade-archive and safe-upgrade-verify on the PATH
```

To use it from Claude Code with one prompt, clone this repository, copy `agents/safe-upgrade-claude-md.md` to `~/.claude/agents/` and the two folders in `skills/` to `~/.claude/skills/`, then say "safe upgrade my CLAUDE.md to claude-opus-5-6".

## Use

```sh
safe-upgrade-archive save ~/.claude/CLAUDE.md --model claude-opus-5-6
# archived 1 file(s) as 2026-12-24-claude-opus-5-6

safe-upgrade-verify extract 2026-12-24-claude-opus-5-6
safe-upgrade-verify run     2026-12-24-claude-opus-5-6
safe-upgrade-verify judge   2026-12-24-claude-opus-5-6
# repeat the four commands above once or twice: each save starts a new run
safe-upgrade-verify apply   2026-12-24-claude-opus-5-6          # dry run: lists what every run drops
safe-upgrade-verify check-new 2026-12-24-claude-opus-5-6        # tests the shorter file as a whole
safe-upgrade-verify apply   2026-12-24-claude-opus-5-6 --write  # replaces the file

safe-upgrade-archive restore 2026-12-24-claude-opus-5-6         # undo
```

Everything is kept in `~/.safe-upgrade-claude-md/archive/<date>-<model>/`: the copies, the checks, every raw answer (`runs/R.n/t1-a-1.txt` ...), the candidate file and `upgrade-report.json`. The folder is outside `~/.claude/`, so a Claude Code update or a profile reset cannot touch it. It holds the text of your rules, so treat it as private.

### Verdicts

Each test gets a verdict first:

| A (old file) | B (empty file) | Verdict |
| --- | --- | --- |
| fails any repeat | any | `keep_bad_test`: the test cannot see the rule, so the rule stays |
| passes all | passes all | `drop` |
| passes all | fails any | `keep` |

Then the rule, from its two tests:

| The two tests | Rule |
| --- | --- |
| both `drop` | `drop` |
| any `keep` | `keep` |
| otherwise, or fewer than two usable tests | `keep_bad_test` |
| kind `path_or_fact`, `safety` or `not_testable`, not tested | `keep_by_kind` |

Last, `apply` compares runs. A dropped rule is removed only when every other finished run of the same file on the same model dropped it too. The others stay, and `upgrade-report.json` lists them as `held_back`. With one run there is nothing to compare, and the output says so.

A model cannot know your paths, names and conventions, and a missed safety rule costs too much to test away. Rules of those two kinds are kept without a test. The third kind, `not_testable`, is a rule that one text answer cannot show, such as when to report progress in a long task. It stays because the tool cannot check it, not because the model was seen to need it.

Before `--write`, `check-new` tests the shorter file. If a test that passed with the old file now fails, the write is refused and the rule and the test are named. You can read the answers and add `--accept-failures`, or keep the old file.

The write is also refused when another or an unknown model answered some of the tests (`--accept-other-model` overrides this), and a changed `--repeats` clears the earlier verdicts and check. `restore` and `--write` stop when a link now sends a file somewhere else than when it was archived. A run stops when an imported file would replace the tested `CLAUDE.md` or become Claude Code configuration. `restore` and `--write` replace a file instead of writing into it, so a hard link to another file is left alone.

An import from outside the target's folder is saved only when you approve that file by name with `--allow-external-import <path>`, and restored only with `--allow-external-imports`. Tests use scratch copies of them, and a run stops when an `@` reference would still reach a file that was not archived. A changed test prompt or a replaced answer also clears the earlier verdicts and check.

`check-new` runs the tests of every compared run, so it uses more calls after two or three runs. A finished run that went stale or was damaged blocks a removal until you finish it again or leave it out with `--exclude-run <archive_id>`. A target that links to a file outside its folder is saved only with `--allow-external-target`.

### How a test run is isolated

Each test is one headless `claude -p` call with no tools and no MCP servers. It starts in a scratch folder in the system temp folder with `--setting-sources project`, so it loads the `CLAUDE.md` of that folder and nothing else. Your user-level file is not loaded, and your real file is never opened during a test.

Before any test, `run` proves this with a probe: a folder holding one made-up rule must show that rule and name only files inside the scratch folder, and a folder with an empty file must show nothing. A reply with anything besides the asked lines also fails. If the probe fails, nothing is run.

### Which model answered

A model router or a fallback can answer with a different model than the one you asked for, and then the verdicts are about that other model. Every answer is logged with the model named in the API reply. The dry run and `upgrade-report.json` show the count per model, with a warning when it is not the one you asked for. A router that also rewrites the model name in the reply cannot be seen.

## Limits

- **A drop is evidence, not proof.** The new model passed two test prompts 3 times each without the rule, in every run you did. [Finding 3](#3-one-run-is-not-enough-to-delete-on) shows the list still got shorter at the fifth run. Read it before writing.
- **Tests are text only.** The model under test has no tools and gives one answer. Rules that only show in long or multi-step work are kept as `not_testable`. A model decides which rules those are, so it can miss one: read the list.
- **The test writer can be wrong.** If a test prompt gives away what the rule would have told the model, the rule looks unneeded. The extractor is told to keep such rules by kind, and `extract-report.json` plus the raw answers let you check.
- **Imports are archived, not tested.** Run the tool on an imported file to upgrade it.
- **`AGENTS.md` for Codex is not supported yet.** The archive works on any file. The test runs use the Claude Code CLI.
- **It uses your Claude Code login.** A run takes 12 model calls for each rule it tests, plus the calls that write and judge the tests.

## Repository map

| Path | What is there |
| --- | --- |
| `bin/` | The two commands: `safe-upgrade-archive` and `safe-upgrade-verify` |
| `src/` | Archive, extract, run, judge, apply and check-new, one file each |
| `scripts/dry-run.js` | The one-command dry run |
| `schema/` | JSON schema of `verification-list.json` |
| `agents/`, `skills/` | The Claude Code agent and its two skills |
| `test/` | Automated tests, with a stand-in for the `claude` CLI |
| `.github/workflows/` | Tests on every pull request, and the npm release |
| `docs/img/` | The figures on this page |
| `docs/figures/` | `render.mjs` draws the still figures. `dry-run-output.txt` is the output of run 5 |

## License

[MIT](LICENSE)
