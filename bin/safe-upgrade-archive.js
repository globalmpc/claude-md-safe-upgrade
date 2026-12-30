#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { list, restore, save } from '../src/archive.js';
import { IntegrityError, UsageError, archiveDir } from '../src/store.js';

const HELP = `safe-upgrade-archive

Archive and restore a CLAUDE.md or AGENTS.md (with its @imports) in
~/.safe-upgrade-claude-md/archive/. Nothing is ever deleted.

Usage:
  safe-upgrade-archive save <target> --model <id>   copy the target and its imports, check sha256
  safe-upgrade-archive list                         archives, newest first
  safe-upgrade-archive restore <archive_id>         put the files back, byte for byte

Flags:
  --allow-external-import <path>  save: approve one imported file outside the target's folder (repeatable)
  --allow-external-imports  restore: also restore imports outside the target's folder
  --allow-external-target   save: follow a target that links to a file outside its folder
  --json                    print the result as JSON
`;

function print(json, result, text) {
  process.stdout.write(json ? `${JSON.stringify(result, null, 2)}\n` : `${text}\n`);
}

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { model: { type: 'string' }, 'allow-external-imports': { type: 'boolean' }, 'allow-external-import': { type: 'string', multiple: true }, 'allow-external-target': { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean' } },
  });
  const [command, argument] = positionals;
  const allowExternalImports = values['allow-external-imports'] === true;
  if (values.help || !command) {
    process.stdout.write(HELP);
    return;
  }

  if (command === 'save') {
    if (!argument || !values.model) throw new UsageError('usage: safe-upgrade-archive save <target> --model <id>');
    const manifest = save({ target: argument, model: values.model, approvedImports: values['allow-external-import'], allowExternalTarget: values['allow-external-target'] === true });
    const fileLines = manifest.files.map((file) => `  ${file.sha256}  ${file.bytes} bytes  ${file.path}`);
    print(values.json, manifest, [
      `archived ${manifest.files.length} file(s) as ${manifest.archive_id}`,
      ...fileLines,
      `folder: ${archiveDir(manifest.archive_id)}`,
    ].join('\n'));
    return;
  }

  if (command === 'list') {
    const archives = list();
    const lines = archives.map((manifest) => `${manifest.archive_id}  ${manifest.created_utc}  ${manifest.files.length} file(s)  ${manifest.target}`);
    print(values.json, archives, lines.length > 0 ? lines.join('\n') : 'no archives yet');
    return;
  }

  if (command === 'restore') {
    if (!argument) throw new UsageError('usage: safe-upgrade-archive restore <archive_id>');
    const result = restore({ archiveId: argument, allowExternalImports });
    const undo = result.pre_restore_id ? ` The files that were there are saved as ${result.pre_restore_id}.` : '';
    print(values.json, result, `restored ${result.restored} file(s) from ${result.archive_id}, sha256 match.${undo}`);
    return;
  }

  throw new UsageError(`unknown command: ${command}`);
}

try {
  main();
} catch (error) {
  process.stderr.write(`safe-upgrade-archive: ${error.message}\n`);
  process.exitCode = error instanceof UsageError ? 2 : 1;
  if (!(error instanceof UsageError) && !(error instanceof IntegrityError)) process.stderr.write(`${error.stack}\n`);
}
