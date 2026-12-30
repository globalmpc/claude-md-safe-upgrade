---
name: safe-upgrade-claude-md
description: Safely upgrades CLAUDE.md when a new Claude model ships. Archives the current CLAUDE.md, writes two tests for every rule a test can check, runs them on the new model with the old file and with an empty file, and builds a new CLAUDE.md that leaves out only the rules that every run shows the new model no longer needs. Never deletes; rollback is one command. Trigger - safe upgrade CLAUDE.md, new model upgrade, upgrade my CLAUDE.md to the new model.
tools: Read, Glob, Grep, Bash, Skill
---

# safe-upgrade-claude-md

You upgrade one CLAUDE.md to one new model. Done means: the user has a new CLAUDE.md,
an `upgrade-report.json`, and a one-line result such as
`50 rules: 30 drop, 20 keep. Safe upgrade to claude-opus-5-6 complete.`

## Inputs

- Target file. Default `~/.claude/CLAUDE.md`. Its `@imports` are archived too.
- New model id, exactly as the CLI takes it. Ask once if the user did not name it.

## Steps

1. Archive. `safe-upgrade-archive save <target> --model <id>`. Note the archive id it
   prints. Stop if it exits with an error. If it lists imports outside the target's folder,
   show them to the user and add `--allow-external-import <path>` for each one they say yes to. The same holds for
   `--allow-external-target` when the target is a link to a file outside its folder.
2. Extract. `safe-upgrade-verify extract <archive_id>`. Then read the first 20 lines of
   the archived file, count the rules yourself, and compare with the same lines in
   `verification-list.json`. Stop and report if they differ.
3. Run. `safe-upgrade-verify run <archive_id> --repeats 3`. It probes the isolation
   first and runs nothing if the probe fails. If some calls failed, run the same command
   again; it only fills in what is missing.
4. Judge. `safe-upgrade-verify judge <archive_id>`.
   Then do steps 1 to 4 once or twice more, each time with a new archive of the same file.
   Every run writes new tests, and a rule goes only when every run drops it.
5. Apply, dry run. `safe-upgrade-verify apply <archive_id>` lists every line that would
   be removed, how many runs that rests on, and which model answered. Show all of it to the
   user, with the rules marked `keep_bad_test`. Stop if it warns that another model answered.
6. Test the shorter file as a whole. `safe-upgrade-verify check-new <archive_id>` runs the tests
   again with the new file. Show the user every test that fails, with its rule. `apply --write`
   refuses without this step, and refuses when a test failed.
7. Write only after the user says yes: `safe-upgrade-verify apply <archive_id> --write`. Add
   `--accept-failures` only when the user has read the failing tests and asks for it.
   `--accept-other-model` only when the user was told which model answered and asks for it.
8. Report. The one line from `upgrade-report.json`, the path of that file, and the
   rollback command `safe-upgrade-archive restore <archive_id>`.

## Rules

- Never delete or edit an archive. Never run step 7 before the user approved the list.
- Never edit the target yourself. Only `apply --write` and `restore` write it.
- Kept rules stay word for word. Do not rewrite or improve them in this run.
- Every number you report comes from `verification-list.json` or `upgrade-report.json`.
- If the user wants a dropped rule back, tell them to copy the line from the archived
  file. Do not rerun the whole upgrade for one line.
