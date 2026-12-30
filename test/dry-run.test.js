import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const DRY_RUN = fileURLToPath(new URL('../scripts/dry-run.js', import.meta.url));

test('a target that links outside its folder stops with the flag to add, not a stack trace', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-upgrade-test-'));
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(root, 'AGENTS.md'), 'shared rules\n');
  const target = path.join(project, 'CLAUDE.md');
  fs.symlinkSync(path.join(root, 'AGENTS.md'), target);

  const result = spawnSync(process.execPath, [DRY_RUN, '--replay', '--target', target], {
    encoding: 'utf8', env: { ...process.env, SAFE_UPGRADE_HOME: path.join(root, 'store') },
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /--allow-external-target/);
  assert.doesNotMatch(result.stderr, /\n\s+at /);
});
