import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { list, readManifest, restore, save, sha256 } from '../src/archive.js';
import { findImportTokens } from '../src/imports.js';
import { IntegrityError, UsageError, archiveDir, replaceFile } from '../src/store.js';

const NOW = new Date(2026, 11, 24, 10, 0, 0);
const MODEL = 'claude-opus-5-6';

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-upgrade-test-'));
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  return { root, project, env: { SAFE_UPGRADE_HOME: path.join(root, 'store') } };
}

// CRLF, no final newline, a NUL byte and non-ASCII text: every byte must survive.
const AWKWARD_BYTES = Buffer.concat([
  Buffer.from('# Rules\r\n\r\n- 답은 한국어로만.\r\n- Keep it short\t \r\n'),
  Buffer.from([0x00, 0xff, 0xfe]),
  Buffer.from('- last line without newline'),
]);

test('save then restore gives back a byte-identical file', () => {
  const { project, env } = sandbox();
  const target = path.join(project, 'CLAUDE.md');
  fs.writeFileSync(target, AWKWARD_BYTES);

  const manifest = save({ target, model: MODEL, env, now: NOW });
  assert.equal(manifest.archive_id, '2026-12-24-claude-opus-5-6');
  assert.equal(manifest.files[0].sha256, sha256(AWKWARD_BYTES));

  fs.writeFileSync(target, 'everything was replaced');
  const result = restore({ archiveId: manifest.archive_id, env, now: NOW });

  assert.equal(result.restored, 1);
  assert.deepEqual(fs.readFileSync(target), AWKWARD_BYTES);
});

test('restore brings back a deleted file', () => {
  const { project, env } = sandbox();
  const target = path.join(project, 'CLAUDE.md');
  fs.writeFileSync(target, AWKWARD_BYTES);
  const manifest = save({ target, model: MODEL, env, now: NOW });

  fs.rmSync(target);
  const result = restore({ archiveId: manifest.archive_id, env, now: NOW });

  assert.equal(result.pre_restore_id, null);
  assert.deepEqual(fs.readFileSync(target), AWKWARD_BYTES);
});

test('restore first archives what is there, so the restore can be undone', () => {
  const { project, env } = sandbox();
  const target = path.join(project, 'CLAUDE.md');
  fs.writeFileSync(target, 'version one\n');
  const first = save({ target, model: MODEL, env, now: NOW });

  fs.writeFileSync(target, 'version two\n');
  const result = restore({ archiveId: first.archive_id, env, now: NOW });
  assert.equal(result.pre_restore_id, '2026-12-24-pre-restore');
  assert.equal(fs.readFileSync(target, 'utf8'), 'version one\n');

  restore({ archiveId: result.pre_restore_id, env, now: NOW });
  assert.equal(fs.readFileSync(target, 'utf8'), 'version two\n');
});

test('imports are archived and restored with the target', () => {
  const { root, project, env } = sandbox();
  const outside = path.join(root, 'shared', 'house-rules.md');
  fs.mkdirSync(path.dirname(outside));
  fs.mkdirSync(path.join(project, 'docs'));
  fs.writeFileSync(outside, 'house rules\n');
  fs.writeFileSync(path.join(project, 'docs', 'style.md'), 'style, see @deeper.md\n');
  fs.writeFileSync(path.join(project, 'docs', 'deeper.md'), 'deeper\n');
  const target = path.join(project, 'CLAUDE.md');
  fs.writeFileSync(target, `See @docs/style.md and @${outside}. Ask @someone/else, not \`@docs/ignored.md\`.\n`);

  assert.throws(() => save({ target, model: MODEL, env, now: NOW }), /--allow-external-import /);
  const manifest = save({ target, model: MODEL, approvedImports: [outside], env, now: NOW });
  assert.deepEqual(manifest.files.map((file) => file.archived_as).sort(), [
    'CLAUDE.md',
    'imports/docs/deeper.md',
    'imports/docs/style.md',
    path.posix.join('imports', '_abs', outside.slice(1).split(path.sep).join('/')),
  ].sort());

  fs.writeFileSync(outside, 'changed\n');
  fs.rmSync(path.join(project, 'docs'), { recursive: true });
  assert.throws(() => restore({ archiveId: manifest.archive_id, env, now: NOW }), /--allow-external-imports/);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'changed\n');
  restore({ archiveId: manifest.archive_id, allowExternalImports: true, env, now: NOW });

  assert.equal(fs.readFileSync(outside, 'utf8'), 'house rules\n');
  assert.equal(fs.readFileSync(path.join(project, 'docs', 'deeper.md'), 'utf8'), 'deeper\n');
});

test('a symlinked target is restored through the link', () => {
  const { root, project, env } = sandbox();
  const real = path.join(root, 'AGENTS.md');
  const link = path.join(project, 'CLAUDE.md');
  fs.writeFileSync(real, 'shared rules\n');
  fs.symlinkSync(real, link);

  assert.throws(() => save({ target: link, model: MODEL, env, now: NOW }), /--allow-external-target/);
  const manifest = save({ target: link, model: MODEL, allowExternalTarget: true, env, now: NOW });
  fs.writeFileSync(real, 'edited\n');
  restore({ archiveId: manifest.archive_id, env, now: NOW });

  assert.equal(fs.readFileSync(real, 'utf8'), 'shared rules\n');
  assert.ok(fs.lstatSync(link).isSymbolicLink());
});

test('a second save on the same day gets a new id and the first archive is untouched', () => {
  const { project, env } = sandbox();
  const target = path.join(project, 'CLAUDE.md');
  fs.writeFileSync(target, 'one\n');
  const first = save({ target, model: MODEL, env, now: NOW });
  fs.writeFileSync(target, 'two\n');
  const second = save({ target, model: MODEL, env, now: new Date(NOW.getTime() + 1000) });

  assert.equal(second.archive_id, '2026-12-24-claude-opus-5-6-2');
  assert.equal(fs.readFileSync(path.join(archiveDir(first.archive_id, env), 'files', 'CLAUDE.md'), 'utf8'), 'one\n');
  assert.deepEqual(list({ env }).map((manifest) => manifest.archive_id), [second.archive_id, first.archive_id]);
});

test('restore refuses a damaged archive and leaves the target alone', () => {
  const { project, env } = sandbox();
  const target = path.join(project, 'CLAUDE.md');
  fs.writeFileSync(target, 'original\n');
  const manifest = save({ target, model: MODEL, env, now: NOW });

  fs.writeFileSync(path.join(archiveDir(manifest.archive_id, env), 'files', 'CLAUDE.md'), 'tampered\n');
  fs.writeFileSync(target, 'current\n');

  assert.throws(() => restore({ archiveId: manifest.archive_id, env, now: NOW }), IntegrityError);
  assert.equal(fs.readFileSync(target, 'utf8'), 'current\n');
});

test('ids that could leave the archive folder are rejected', () => {
  const { project, env } = sandbox();
  const target = path.join(project, 'CLAUDE.md');
  fs.writeFileSync(target, 'x\n');

  assert.throws(() => save({ target, model: '../../etc', env, now: NOW }), UsageError);
  assert.throws(() => readManifest('../outside', env), UsageError);
  assert.throws(() => restore({ archiveId: 'no-such-archive', env, now: NOW }), UsageError);
});

test('import tokens ignore code, emails and trailing punctuation', () => {
  const text = [
    'Read @docs/a.md, then (@~/b.md).',
    'Mail someone@example.com or run `@not/this.md`.',
    '```',
    '@inside/fence.md',
    '```',
  ].join('\n');
  assert.deepEqual(findImportTokens(text), ['docs/a.md', '~/b.md']);
});

test('restore does not follow a link that appeared after the archive', () => {
  const { root, project, env } = sandbox();
  const target = path.join(project, 'CLAUDE.md');
  fs.writeFileSync(target, 'rules\n');
  const { archive_id: archiveId } = save({ target, model: MODEL, env, now: NOW });

  const other = path.join(root, 'other.txt');
  fs.writeFileSync(other, 'not yours\n');
  fs.rmSync(target);
  fs.symlinkSync(other, target);

  assert.throws(() => restore({ archiveId, env, now: NOW }), IntegrityError);
  assert.equal(fs.readFileSync(other, 'utf8'), 'not yours\n');
});

test('archives are readable by their owner only', { skip: process.platform === 'win32' }, () => {
  const { project, env } = sandbox();
  const target = path.join(project, 'CLAUDE.md');
  fs.writeFileSync(target, 'private\n', { mode: 0o600 });
  const { archive_id: archiveId } = save({ target, model: MODEL, env, now: NOW });
  const dir = archiveDir(archiveId, env);

  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(dir, 'files', 'CLAUDE.md')).mode & 0o777, 0o600);
});

test('restore never writes through a hard link to another file', () => {
  const { root, project, env } = sandbox();
  const target = path.join(project, 'CLAUDE.md');
  fs.writeFileSync(target, 'rules\n');
  const { archive_id: archiveId } = save({ target, model: MODEL, env, now: NOW });

  const other = path.join(root, 'other.txt');
  fs.writeFileSync(other, 'not yours\n');
  fs.rmSync(target);
  fs.linkSync(other, target);
  restore({ archiveId, env, now: NOW });

  assert.equal(fs.readFileSync(target, 'utf8'), 'rules\n');
  assert.equal(fs.readFileSync(other, 'utf8'), 'not yours\n');
  assert.deepEqual(fs.readdirSync(project), ['CLAUDE.md'], 'no temporary file is left');
});

test('save does not read or traverse an external import that was not approved', () => {
  const { root, project, env } = sandbox();
  const shared = path.join(root, 'shared');
  fs.mkdirSync(shared);
  const outer = path.join(shared, 'outer.md');
  const nested = path.join(shared, 'nested.md');
  fs.writeFileSync(nested, 'secret\n');
  fs.writeFileSync(outer, 'outer @nested.md\n');
  const target = path.join(project, 'CLAUDE.md');
  fs.writeFileSync(target, `See @${outer}\n`);

  assert.throws(
    () => save({ target, model: MODEL, env, now: NOW }),
    (error) => error instanceof UsageError && error.message.includes(fs.realpathSync(outer)) && !error.message.includes('nested.md'),
  );
});

test('replaceFile refuses a symlink substituted after destination validation', () => {
  const { root, project } = sandbox();
  const target = path.join(project, 'CLAUDE.md');
  const other = path.join(root, 'other.txt');
  fs.writeFileSync(target, 'original\n');
  fs.writeFileSync(other, 'untouched\n');
  const expected = fs.realpathSync(target);

  fs.rmSync(target);
  fs.symlinkSync(other, target);
  assert.throws(() => replaceFile(target, 'hijacked\n', 0o644, expected), IntegrityError);
  assert.equal(fs.readFileSync(other, 'utf8'), 'untouched\n');
});

test('a target named like a report cannot write over its own backup', () => {
  const { project, env } = sandbox();
  const target = path.join(project, 'extract-report.json');
  fs.writeFileSync(target, 'rules\n');
  const { archive_id: archiveId } = save({ target, model: MODEL, env, now: NOW });
  fs.writeFileSync(path.join(archiveDir(archiveId, env), 'extract-report.json'), '{}');

  restore({ archiveId, env, now: NOW });
  assert.equal(fs.readFileSync(target, 'utf8'), 'rules\n');
});

test('a file imported by an approved file needs its own approval', () => {
  const { root, project, env } = sandbox();
  const shared = path.join(root, 'shared');
  fs.mkdirSync(shared);
  fs.writeFileSync(path.join(shared, 'private.md'), 'secret\n');
  fs.writeFileSync(path.join(shared, 'house.md'), 'house @private.md\n');
  const target = path.join(project, 'CLAUDE.md');
  fs.writeFileSync(target, `See @${path.join(shared, 'house.md')}\n`);

  assert.throws(
    () => save({ target, model: MODEL, approvedImports: [path.join(shared, 'house.md')], env, now: NOW }),
    /not approved: \S*private\.md/,
  );
});

test('extra ".." in an absolute import stays inside the archive', () => {
  const { root, project, env } = sandbox();
  const outside = path.join(root, 'outside.md');
  fs.writeFileSync(outside, 'x\n');
  const target = path.join(project, 'CLAUDE.md');
  fs.writeFileSync(target, `See @/..${'/..'.repeat(20)}${outside}\n`);

  const manifest = save({ target, model: MODEL, approvedImports: [outside], env, now: NOW });
  assert.ok(manifest.files.every((file) => !file.archived_as.split('/').includes('..')));
});

test('a manifest copied from another archive is refused', () => {
  const { project, env } = sandbox();
  const target = path.join(project, 'CLAUDE.md');
  fs.writeFileSync(target, 'one\n');
  const first = save({ target, model: MODEL, env, now: NOW });
  const second = save({ target, model: MODEL, env, now: NOW });
  fs.copyFileSync(
    path.join(archiveDir(second.archive_id, env), 'manifest.json'),
    path.join(archiveDir(first.archive_id, env), 'manifest.json'),
  );

  assert.throws(() => restore({ archiveId: first.archive_id, env, now: NOW }), IntegrityError);
});
