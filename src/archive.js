// save / list / restore. Archives are written once and never edited or deleted.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { collectImports } from './imports.js';
import {
  IntegrityError, UsageError, archiveDir, archiveRoot, assertSafeName, assertSameDestination, canonicalPath, expandHome,
  isInside, localDate, makePrivateDir, replaceFile, withTargetLocks,
} from './store.js';

const MANIFEST_NAME = 'manifest.json';
const PRE_RESTORE_MODEL = 'pre-restore';
/** Originals live apart from reports and verdicts, so no step can write over a backup. */
const FILES_DIR = 'files';

export function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function archivedNameFor(filePath, targetPath) {
  if (filePath === targetPath) return path.basename(targetPath);
  const relative = path.relative(path.dirname(targetPath), filePath);
  if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
    return path.posix.join('imports', relative.split(path.sep).join('/'));
  }
  const root = path.parse(filePath).root;
  const withoutRoot = filePath.slice(root.length).split(path.sep).join('/').replaceAll(':', '_');
  return path.posix.join('imports', '_abs', withoutRoot);
}

/**
 * An import can name any file, such as ~/.gitconfig, and a restore writes every archived file.
 * So files outside the target's folder are archived or restored only when the user says so.
 */
function assertImportsAllowed(targetPath, importPaths, allowed) {
  const folder = canonicalPath(path.dirname(targetPath));
  const outside = importPaths.filter((filePath) => !isInside(folder, filePath));
  if (outside.length > 0 && !allowed) {
    throw new UsageError(`${targetPath} imports files outside its folder: ${outside.join(', ')}. Check the list, then add --allow-external-imports to restore them`);
  }
}

function nextFreeArchiveId(baseId, env) {
  let candidate = baseId;
  for (let suffix = 2; fs.existsSync(archiveDir(candidate, env)); suffix += 1) {
    candidate = `${baseId}-${suffix}`;
  }
  return candidate;
}

function writeArchive({ model, targetPath, filePaths, env, now }) {
  const archiveId = nextFreeArchiveId(`${localDate(now)}-${model}`, env);
  const dir = archiveDir(archiveId, env);
  makePrivateDir(archiveRoot(env));
  makePrivateDir(dir);

  const files = filePaths.map((filePath) => {
    const bytes = fs.readFileSync(filePath);
    const archivedAs = archivedNameFor(filePath, targetPath);
    const destination = insideArchive(path.join(dir, FILES_DIR), archivedAs);
    fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
    fs.writeFileSync(destination, bytes, { flag: 'wx', mode: 0o600 });
    return {
      path: filePath,
      real_path: canonicalPath(filePath),
      mode: fs.statSync(filePath).mode & 0o777,
      archived_as: archivedAs,
      sha256: sha256(bytes),
      bytes: bytes.length,
    };
  });

  const manifest = {
    version: 1,
    archive_id: archiveId,
    model,
    created_utc: now.toISOString(),
    target: targetPath,
    files_dir: FILES_DIR,
    files,
  };
  verifyArchive(manifest, env);
  fs.writeFileSync(path.join(dir, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  return manifest;
}

/** Where the copy of one file is kept. Archives made before `files_dir` keep it at the top. */
export function archivedPath(manifest, file, env = process.env) {
  return insideArchive(path.join(archiveDir(manifest.archive_id, env), manifest.files_dir ?? ''), file.archived_as);
}

function insideArchive(folder, name) {
  const filePath = path.join(folder, name);
  if (!isInside(folder, filePath)) throw new IntegrityError(`${name} would leave the archive folder; nothing was written`);
  return filePath;
}

/** Re-reads every archived copy and compares it with the manifest. */
export function verifyArchive(manifest, env = process.env) {
  for (const file of manifest.files) {
    const copy = archivedPath(manifest, file, env);
    const actual = fs.existsSync(copy) ? sha256(fs.readFileSync(copy)) : 'missing';
    if (actual !== file.sha256) {
      throw new IntegrityError(`archive ${manifest.archive_id}: ${file.archived_as} is ${actual}, manifest says ${file.sha256}`);
    }
  }
}

export function readManifest(archiveId, env = process.env) {
  const manifestPath = path.join(archiveDir(archiveId, env), MANIFEST_NAME);
  if (!fs.existsSync(manifestPath)) throw new UsageError(`no archive named ${archiveId}`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.archive_id !== archiveId) {
    throw new IntegrityError(`the manifest of ${archiveId} belongs to archive ${manifest.archive_id}`);
  }
  return manifest;
}

/** Call this before the target is read: a link can point at any file. */
export function assertTargetAllowed(targetPath, allowExternalTarget) {
  const destination = canonicalPath(targetPath);
  if (!allowExternalTarget && !isInside(canonicalPath(path.dirname(targetPath)), destination)) {
    throw new UsageError(`${targetPath} is a link to ${destination}, outside its folder. Its contents would be sent to the model; add --allow-external-target if that is meant`);
  }
}

/** Copies the target and its @imports into a new archive and checks the copies. */
export function save({ target, model, approvedImports = [], allowExternalTarget = false, env = process.env, now = new Date() }) {
  assertSafeName(model, 'model id');
  const targetPath = path.resolve(expandHome(target));
  if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isFile()) {
    throw new UsageError(`target is not a file: ${targetPath}`);
  }
  assertTargetAllowed(targetPath, allowExternalTarget);
  const approved = new Set(approvedImports.map((filePath) => canonicalPath(path.resolve(expandHome(filePath)))));
  const { imports, unauthorized } = collectImports(targetPath, { isApproved: (filePath) => approved.has(filePath) });
  if (unauthorized.length > 0) {
    // An approved file can import more, so each new path has to be approved by name too.
    const flags = unauthorized.map((filePath) => `--allow-external-import ${filePath}`).join(' ');
    throw new UsageError(`${targetPath} imports files outside its folder that you have not approved: ${unauthorized.join(', ')}. Check each one, then add ${flags}`);
  }
  const filePaths = [targetPath, ...imports];
  return writeArchive({ model, targetPath, filePaths, env, now });
}

/** Archive folders whose manifest is gone. `list` cannot show them. */
export function archivesWithoutManifest(env = process.env) {
  const root = archiveRoot(env);
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !fs.existsSync(path.join(root, entry.name, MANIFEST_NAME)))
    .map((entry) => entry.name);
}

/** Archives, newest first. */
export function list({ env = process.env } = {}) {
  const root = archiveRoot(env);
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(root, entry.name, MANIFEST_NAME)))
    .map((entry) => {
      const manifest = JSON.parse(fs.readFileSync(path.join(root, entry.name, MANIFEST_NAME), 'utf8'));
      // The folder names the archive. A manifest that disagrees is marked as damaged.
      return { ...manifest, archive_id: entry.name, is_mismatched: manifest.archive_id !== entry.name };
    })
    .sort((a, b) => b.created_utc.localeCompare(a.created_utc));
}

/**
 * Puts every archived file back at its original path, byte for byte.
 * The files that are there now are archived first, so a restore can be undone.
 */
export function restore({ archiveId, allowExternalImports = false, env = process.env, now = new Date() }) {
  const manifest = readManifest(archiveId, env);
  verifyArchive(manifest, env);
  const imports = manifest.files.filter((file) => file.path !== manifest.target).map((file) => file.real_path ?? file.path);
  assertImportsAllowed(manifest.target, imports, allowExternalImports);
  manifest.files.forEach(assertSameDestination);

  const destinations = manifest.files.map((file) => file.real_path ?? file.path);
  // Locked from before the backup until the last file is written.
  const preRestore = withTargetLocks(destinations, env, () => {
    const currentFiles = manifest.files.map((file) => file.path).filter((filePath) => fs.existsSync(filePath));
    const backup = currentFiles.length > 0
      ? writeArchive({ model: PRE_RESTORE_MODEL, targetPath: manifest.target, filePaths: currentFiles, env, now })
      : null;
    // What each destination must still hold when it is replaced: what was backed up, or nothing.
    const expected = new Map(manifest.files.map((file, index) => [
      destinations[index], backup?.files.find((saved) => saved.path === file.path)?.sha256 ?? null,
    ]));

    manifest.files.forEach((file, index) => {
      const bytes = fs.readFileSync(archivedPath(manifest, file, env));
      const destination = destinations[index];
      fs.mkdirSync(path.dirname(file.path), { recursive: true });
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      // The mode only applies when the file has to be created again.
      replaceFile(file.path, bytes, file.mode, destination, expected.get(destination));
      expected.set(destination, file.sha256);
      const actual = sha256(fs.readFileSync(file.path));
      if (actual !== file.sha256) {
        throw new IntegrityError(`restore of ${file.path} gave ${actual}, manifest says ${file.sha256}`);
      }
    });
    return backup;
  });
  return { archive_id: archiveId, restored: manifest.files.length, pre_restore_id: preRestore?.archive_id ?? null };
}
