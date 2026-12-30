// Where archives live, and the checks that keep ids from escaping that folder.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** A mistake in how the tool was called. Exit code 2. */
export class UsageError extends Error {}

/** Bytes on disk do not match what the manifest says. Exit code 1. */
export class IntegrityError extends Error {}

export function storeRoot(env = process.env) {
  return env.SAFE_UPGRADE_HOME || path.join(os.homedir(), '.safe-upgrade-claude-md');
}

export function archiveRoot(env = process.env) {
  return path.join(storeRoot(env), 'archive');
}

export function assertSafeName(value, what) {
  if (typeof value !== 'string' || !SAFE_NAME.test(value) || value.includes('..')) {
    throw new UsageError(`${what} may only contain letters, digits, dots, dashes and underscores: ${value}`);
  }
  return value;
}

export function archiveDir(archiveId, env = process.env) {
  return path.join(archiveRoot(env), assertSafeName(archiveId, 'archive id'));
}

/** The store holds private instructions and model answers: only the owner may enter it. */
export function makePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

/** Where a write to this path would really land, also when the file or its folder is gone. */
export function canonicalPath(filePath) {
  try {
    return fs.realpathSync(filePath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const parent = canonicalPath(path.dirname(filePath));
  const here = path.join(parent, path.basename(filePath));
  const link = fs.lstatSync(here, { throwIfNoEntry: false });
  return link?.isSymbolicLink() ? canonicalPath(path.resolve(parent, fs.readlinkSync(here))) : here;
}

/** Refuses to write when a link now sends the path somewhere else than when it was archived. */
export function assertSameDestination(file) {
  const expected = file.real_path ?? file.path;
  const actual = canonicalPath(file.path);
  if (actual !== expected) {
    throw new IntegrityError(`${file.path} now points to ${actual}, but ${expected} was archived; nothing was written`);
  }
}

export function isInside(folder, filePath) {
  const relative = path.relative(folder, filePath);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function assertDestinationIntact(filePath, destination) {
  const actual = canonicalPath(filePath);
  if (actual !== destination) {
    throw new IntegrityError(`${filePath} now points to ${actual}, but ${destination} was expected; nothing was written`);
  }
  const parent = path.dirname(destination);
  const actualParent = canonicalPath(parent);
  if (actualParent !== parent) {
    throw new IntegrityError(`${parent} now points to ${actualParent}; nothing was written`);
  }
  const link = fs.lstatSync(destination, { throwIfNoEntry: false });
  if (link?.isSymbolicLink()) {
    throw new IntegrityError(`${destination} became a symbolic link; nothing was written`);
  }
  return link;
}

/**
 * Puts a new file in the place of the old one instead of writing into it, so a hard link to
 * another file is never written through. A symlink stays: the file it points to is replaced.
 */
export function currentSha256(filePath) {
  return fs.existsSync(filePath) ? crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex') : null;
}

export function replaceFile(filePath, bytes, newFileMode = 0o644, expectedDestination = canonicalPath(filePath), expectedSha256) {
  const destination = expectedDestination;
  const existing = assertDestinationIntact(filePath, destination);
  const temporary = path.join(path.dirname(destination), `.safe-upgrade-${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 });
    fs.chmodSync(temporary, existing ? existing.mode & 0o777 : newFileMode);
    assertDestinationIntact(filePath, destination);
    // Read again at the last moment, so an edit saved meanwhile is not written over.
    // null means that no file was there, undefined that the caller does not care.
    if (expectedSha256 !== undefined && currentSha256(destination) !== expectedSha256) {
      throw new IntegrityError(`${filePath} changed while it was being written; nothing was written`);
    }
    fs.renameSync(temporary, destination);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

export function expandHome(filePath) {
  if (filePath === '~') return os.homedir();
  if (filePath.startsWith('~/')) return path.join(os.homedir(), filePath.slice(2));
  return filePath;
}

export function localDate(now = new Date()) {
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** Takes a lock file, also one left by a process that has ended. Returns how to release it. */
function acquireLock(lockFile, busyMessage) {
  const payload = JSON.stringify({ pid: process.pid, started_utc: new Date().toISOString() });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(lockFile, payload, { flag: 'wx', mode: 0o600 });
      return () => fs.rmSync(lockFile, { force: true });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const owner = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        if (Number.isInteger(owner.pid) && !isProcessAlive(owner.pid)) {
          fs.rmSync(lockFile, { force: true });
          continue;
        }
      } catch {
        // Lock file is unreadable or being removed; fall through to error.
      }
      break;
    }
  }
  throw new UsageError(busyMessage);
}

function archiveLock(archiveId, env) {
  return acquireLock(path.join(archiveDir(archiveId, env), '.lock'), `another operation is already running on archive ${archiveId}; wait for it to finish`);
}

function targetLock(destination, env) {
  const dir = path.join(storeRoot(env), 'locks');
  makePrivateDir(dir);
  const name = crypto.createHash('sha256').update(destination).digest('hex');
  return acquireLock(path.join(dir, `${name}.lock`), `another write to ${destination} is running; wait for it to finish`);
}

/** Serializes operations that mutate evidence or verdicts for an archive. */
export async function withArchiveLock(archiveId, env, fn) {
  const release = archiveLock(archiveId, env);
  try {
    return await fn();
  } finally {
    release();
  }
}

/** Takes every lock before `fn` runs, and gives back those taken if one is busy. */
function withLocks(names, lock, fn) {
  const releases = [];
  try {
    for (const name of [...new Set(names)].sort()) releases.push(lock(name));
    return fn();
  } finally {
    for (const release of releases) release();
  }
}

/** For synchronous work that rests on the evidence of several archives. */
export function withArchiveLocks(archiveIds, env, fn) {
  return withLocks(archiveIds, (archiveId) => archiveLock(archiveId, env), fn);
}

/** One write at a time to each real file, also from different archives. */
export function withTargetLocks(destinations, env, fn) {
  return withLocks(destinations, (destination) => targetLock(destination, env), fn);
}
