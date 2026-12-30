# Security

## What the tool reads

- The `CLAUDE.md` you name (default `~/.claude/CLAUDE.md`) and the files it imports with `@`.

## What the tool writes

- Its own store, `~/.safe-upgrade-claude-md/`. It holds copies of your rules and every raw answer, so treat it as private.
- Scratch folders in the system temp folder, removed after each run.
- Your real `CLAUDE.md`, only with `apply --write` or `restore`.

## Network

The tool makes no network requests itself. It starts the `claude` CLI, which sends the text of your `CLAUDE.md` and the test prompts to the model with your own Claude Code login. Test calls have no tools and no MCP servers.

## Reporting a problem

Open a GitHub issue without your rules or the store in it. For anything sensitive, write to mpc@globalmpc.tech.
