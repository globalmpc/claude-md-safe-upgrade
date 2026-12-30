---
name: safe-upgrade-archive
description: Archive and restore CLAUDE.md or AGENTS.md (with @imports) in an independent folder, ~/.safe-upgrade-claude-md/archive/, with a sha256 manifest. Never deletes. Used by the safe-upgrade-claude-md agent. Trigger - archive CLAUDE.md, back up CLAUDE.md, restore CLAUDE.md, roll back CLAUDE.md.
---

# safe-upgrade-archive

The archive folder is outside `~/.claude/` on purpose: a Claude Code update, a profile
reset or another tool cannot touch it.

```
~/.safe-upgrade-claude-md/
  archive/<YYYY-MM-DD>-<model-id>/
    manifest.json            # target, model, created_utc, files_dir, files: [{path, archived_as, sha256, bytes}]
    files/CLAUDE.md          # byte copy, never edited
    files/imports/...        # every @import
    verification-list.json   # written later by safe-upgrade-verify
    runs/R.n/{a,b}-<k>.txt   # raw outputs
    new/CLAUDE.md            # the candidate file
    upgrade-report.json
```

| Command | Does |
|---|---|
| `safe-upgrade-archive save <target> --model <id>` | copies the target and its imports, writes the manifest, re-reads every copy and compares sha256; exit 1 on any mismatch |
| `safe-upgrade-archive list` | archives, newest first |
| `safe-upgrade-archive restore <archive_id>` | copies the files back to their original paths, then compares sha256 with the manifest; byte-identical or exit 1 |

If the commands are not on the PATH, run them as `node <repo>/bin/safe-upgrade-archive.js`.

## Rules

- Never delete or edit an archive.
- A second `save` on the same day gets a new id (`-2`, `-3`). Nothing is overwritten.
- `restore` first archives the files that are there now as `<date>-pre-restore`, so a
  restore can be undone with another `restore`.
- `restore` refuses an archive whose copies no longer match the manifest.
- `save` and `restore` refuse imports outside the target's folder. Show the user the listed
  files. For `save`, add `--allow-external-import <path>` for each file the user says yes to;
  an approved file can import more, so ask again. For `restore`, add `--allow-external-imports`.
- `save` refuses a target that links outside its folder. Show the user where it points, and add
  `--allow-external-target` only when the user says yes.
