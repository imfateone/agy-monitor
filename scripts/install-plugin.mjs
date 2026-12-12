import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync, cpSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const marker = '.update-in-progress';
const excluded = new Set(['node_modules', '__pycache__', 'backups', marker]);
const copyOptions = {
  recursive: true,
  verbatimSymlinks: true,
  filter: path => !excluded.has(basename(path)),
};

function inside(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || !(rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel));
}

// Resolve existing ancestors before creating any directories, including on first install.
function canonical(path) {
  let existing = resolve(path);
  while (!existsSync(existing)) {
    if (dirname(existing) === existing) throw new Error('Installation volume is unavailable');
    existing = dirname(existing);
  }
  return resolve(realpathSync(existing), relative(existing, resolve(path)));
}

function assertPlugin(dir) {
  const manifest = join(dir, 'plugin.json');
  if (!lstatSync(manifest, { throwIfNoEntry: false })?.isFile()
      || JSON.parse(readFileSync(manifest, 'utf8'))?.name !== 'agy-monitor') {
    throw new Error('Not an AGY Monitor plugin directory: ' + dir);
  }
}

function assertTarget(target, transactionId = '') {
  const st = lstatSync(target, { throwIfNoEntry: false });
  if (!st) return 'new';
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('Target must be a real directory');
  const files = readdirSync(target);
  if (files.includes(marker) && (!transactionId || readRecord(join(target, marker)) !== transactionId)) {
    throw new Error('Unrecognized update marker. Check for an active installer and inspect ' + join(target, marker));
  }
  if (files.every(name => name === marker)) return 'empty';
  assertPlugin(target);
  return 'installed';
}

function checkedTarget(input, source, backups) {
  if (typeof input !== 'string' || !input.trim()) throw new Error('Target directory is required');
  const dest = resolve(input);
  if (lstatSync(dest, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('Refusing a linked installation target');
  }
  const target = canonical(dest);
  if (dirname(target) === target || inside(target, canonical(homedir()))
      || [source, backups].some(path => inside(path, target) || inside(target, path))) {
    throw new Error('Unsafe or overlapping installation target: ' + target);
  }
  return target;
}

function pruneBackups(root) {
  // Only remove recognizable plugin backups, never unrelated timestamped folders.
  const backups = readdirSync(root, { withFileTypes: true })
    .filter(e => e.isDirectory() && /^\d{8}-\d{6}(?:-\d{3})?$/.test(e.name))
    .map(e => join(root, e.name))
    .filter(path => {
      try { assertPlugin(path); return true; } catch { return false; }
    })
    .sort().reverse();
  for (const path of backups.slice(5)) {
    if (dirname(realpathSync(path)) === root) rmSync(path, { recursive: true });
  }
}

function retainRuntimeDirs(existing, stage) {
  // The host can install its SDK in node_modules under a sidecar.
  for (const entry of readdirSync(existing, { withFileTypes: true })) {
    const oldPath = join(existing, entry.name);
    const nextPath = join(stage, entry.name);
    if (entry.name === marker) continue;
    if (excluded.has(entry.name)) {
      cpSync(oldPath, nextPath, { recursive: true, verbatimSymlinks: true });
    } else if (entry.isDirectory() && lstatSync(nextPath, { throwIfNoEntry: false })?.isDirectory()) {
      retainRuntimeDirs(oldPath, nextPath);
    }
  }
}

function validateStage(stage, skipTests) {
  assertPlugin(stage);
  const sidecar = join(stage, 'sidecars', 'agy_monitor');
  JSON.parse(readFileSync(join(sidecar, 'sidecar.json'), 'utf8'));
  const check = (args) => {
    const result = spawnSync(process.execPath, args, { cwd: stage, stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error('Staged plugin validation failed');
  };
  check(['--check', join(sidecar, 'server.mjs')]);
  if (!skipTests) {
    const tests = readdirSync(join(stage, 'test')).filter(name => name.endsWith('.test.mjs')).sort();
    if (!tests.includes('telemetry.test.mjs')) throw new Error('Missing plugin tests');
    check(['--test', ...tests.map(f => join(stage, 'test', f))]);
  }
}

const stat = path => lstatSync(path, { throwIfNoEntry: false });
const writeRecord = (path, value) => writeFileSync(path, value + '\n', {
  flag: 'wx', mode: 0o600, flush: true,
});

function readRecord(path) {
  if (!stat(path)?.isFile()) throw new Error('Missing or linked transaction record: ' + path);
  return readFileSync(path, 'utf8').trim();
}

function ownerRecord(id, target, state) {
  return JSON.stringify({ version: 1, id, target, state, host: hostname(), pid: process.pid });
}

function verifyDeadOwner(path, id, target) {
  const owner = JSON.parse(readRecord(path));
  if (owner?.version !== 1 || owner.id !== id || owner.target !== target || owner.host !== hostname()
      || !['new', 'empty', 'installed'].includes(owner.state)
      || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || owner.pid > 0x7fffffff) {
    throw new Error('Unrecognized transaction owner');
  }
  try {
    process.kill(owner.pid, 0); // Check liveness only. Permission errors are NOT proof of death.
  } catch (error) {
    if (error.code === 'ESRCH') return owner.state;
    throw error;
  }
  throw new Error('Another plugin update is in progress (PID ' + owner.pid + ')');
}

function releaseLock(mutex, id) {
  // Detach the entire transaction before cleanup. A crash during recursive
  // removal must not strand a partially erased lock or erase a newer owner's lock.
  const parent = dirname(mutex);
  const trash = join(parent, '.agy-monitor-cleanup-' + id);
  const entries = readdirSync(mutex);
  if (entries.length !== 1 || entries[0] !== id || stat(trash)
      || !stat(mutex)?.isDirectory() || dirname(realpathSync(mutex)) !== parent) {
    throw new Error('Unexpected install lock contents: ' + mutex);
  }
  renameSync(mutex, trash);
  if (dirname(realpathSync(trash)) === parent) {
    rmSync(trash, { recursive: true, force: true, maxRetries: 3 });
  }
}

function recoverInstall(mutex, target) {
  if (!stat(mutex)?.isDirectory()) throw new Error('Unrecognized or linked install lock');
  const entries = readdirSync(mutex);
  const id = entries[0];
  if (entries.length !== 1 || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) {
    throw new Error('Install lock has no recognized transaction');
  }
  const work = join(mutex, id);
  if (!stat(work)?.isDirectory()) throw new Error('Invalid transaction directory');
  const state = verifyDeadOwner(join(work, 'owner.json'), id, target);

  // Only one process may recover this exact transaction. A later retry can
  // recover a killed recovery process too; never assume that age alone is safe.
  const files = readdirSync(work);
  if (files.some(f => !['owner.json', 'prepared', 'new', 'previous'].includes(f) && !/^recovery-\d+\.json$/.test(f))) {
    throw new Error('Unknown transaction files');
  }
  const claims = files.filter(f => f.startsWith('recovery-')).length;
  for (let i = 0; i < claims; i++) {
    if (verifyDeadOwner(join(work, 'recovery-' + i + '.json'), id, target) !== state) {
      throw new Error('Recovery state mismatch');
    }
  }
  writeRecord(join(work, 'recovery-' + claims + '.json'), ownerRecord(id, target, state));

  const stage = join(work, 'new');
  const previous = join(work, 'previous');
  const prepared = join(work, 'prepared');
  const liveLock = join(target, marker);
  const marked = path => readRecord(join(path, marker)) === id;
  const present = !!stat(target);
  const staged = !!stat(stage);
  const hadOld = !!stat(previous);
  const ready = !!stat(prepared);
  if ((present && !stat(target).isDirectory()) || (staged && !stat(stage).isDirectory())
      || (ready && readRecord(prepared) !== id)) throw new Error('Transaction paths changed');
  const markedLive = present && !!stat(liveLock);
  if (markedLive && (!ready || !marked(target))) throw new Error('Unexpected update marker');

  if (hadOld) {
    if (!ready || state === 'new' || assertTarget(previous, id) !== state || !marked(previous)) {
      throw new Error('Cannot verify the previous plugin');
    }
    if (present) {
      if (staged || assertTarget(target, id) !== 'installed') throw new Error('Ambiguous publication');
      // Removing the live marker is the commit point. Do not roll back a
      // committed new version; otherwise restore the known working directory.
      if (markedLive) renameSync(target, stage);
    }
    if (!present || markedLive) {
      renameSync(previous, target);
      unlinkSync(liveLock);
    }
  } else if (state === 'new' && present) {
    // A first install has no old version. Finish only a verified publication.
    if (!ready || staged || assertTarget(target, id) !== 'installed') throw new Error('Unexpected new target');
    if (markedLive) unlinkSync(liveLock);
  } else {
    if (assertTarget(target, id) !== state || (markedLive && (!staged || !marked(stage)))) {
      throw new Error('Original installation no longer matches the transaction');
    }
    // Stopped after marking the original, but before moving it (or after undo).
    if (markedLive) unlinkSync(liveLock);
  }
  releaseLock(mutex, id);
}

function acquireLock(mutex, target) {
  try { mkdirSync(mutex, { mode: 0o700 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    try { recoverInstall(mutex, target); }
    catch (cause) {
      throw new Error(cause.message + '. Wait for active installs to finish; if none are running, '
        + 'preserve the target and inspect the lock and previous version before retrying: ' + mutex, { cause });
    }
    mkdirSync(mutex, { mode: 0o700 });
  }
}

export function installPlugin({
  target: input, source = join(repo, 'plugin'), backupRoot = join(repo, 'backups'),
  skipTests = false, rename = renameSync,
}) {
  source = realpathSync(source);
  assertPlugin(source);
  const backups = canonical(backupRoot);
  const target = checkedTarget(input, source, backups);
  const parent = dirname(target);
  mkdirSync(parent, { recursive: true });
  const mutex = join(parent, '.' + basename(target) + '.install-lock');
  const id = randomUUID();
  const work = join(mutex, id);
  const stage = join(work, 'new');
  const previous = join(work, 'previous');
  let backup, markerOwner;
  let oldMarked = false, movedOld = false, published = false, preserve = false;
  acquireLock(mutex, target);
  const liveLock = join(target, marker);
  try {
    mkdirSync(work, { mode: 0o700 });
    const state = assertTarget(target);
    writeRecord(join(work, 'owner.json'), ownerRecord(id, target, state));
    cpSync(source, stage, copyOptions);
    validateStage(stage, skipTests);

    if (assertTarget(target) !== state) throw new Error('Target changed while staging the plugin');
    if (state === 'installed') {
      mkdirSync(backups, { recursive: true });
      const stamp = new Date().toISOString().replace(/[-:.Z]/g, '').replace('T', '-').replace(/(\d{6})(\d{3})$/, '$1-$2');
      backup = join(backups, stamp);
      mkdirSync(backup);
      cpSync(target, backup, copyOptions);
      assertPlugin(backup);
      retainRuntimeDirs(target, stage);
    }
    writeRecord(join(stage, marker), id);
    writeRecord(join(work, 'prepared'), id);
    if (state !== 'new') {
      // Record ownership immediately after exclusive creation, not after the
      // write/flush: a full disk can fail either step while leaving a file.
      const fd = openSync(liveLock, 'wx', 0o600);
      oldMarked = true;
      try {
        markerOwner = fstatSync(fd, { bigint: true });
        writeFileSync(fd, id + '\n');
        fsyncSync(fd);
      } finally { closeSync(fd); }
      rename(target, previous);
      movedOld = true;
    }
    rename(stage, target);
    published = true;
    unlinkSync(liveLock);
    oldMarked = false;
    movedOld = false;
  } catch (error) {
    try {
      if (published) renameSync(target, stage);
      if (movedOld) {
        renameSync(previous, target);
        movedOld = false;
      }
      if (oldMarked) {
        const current = lstatSync(liveLock, { bigint: true });
        if (!markerOwner || !current.isFile() || current.ino !== markerOwner.ino || current.dev !== markerOwner.dev) {
          throw new Error('Update marker ownership changed');
        }
        unlinkSync(liveLock);
      }
    } catch (restoreError) {
      preserve = true;
      throw new AggregateError([error, restoreError], 'Restore failed; preserve and inspect ' + work);
    }
    throw error;
  } finally {
    if (!preserve) {
      try {
        if (stat(work)) releaseLock(mutex, id);
        else rmdirSync(mutex);
      } catch (error) { console.warn('Install lock cleanup failed:', error.message); }
    }
  }
  if (backup) {
    try { pruneBackups(backups); } catch (error) { console.warn('Backup cleanup failed:', error.message); }
  }
  return { target, backup };
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const [target, option, ...extra] = process.argv.slice(2);
  if (extra.length || (option && option !== '--skip-tests')) throw new Error('Invalid installer arguments');
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 13)) throw new Error('Node.js 22.13+ is required');
  const result = installPlugin({ target, skipTests: option === '--skip-tests' });
  if (result.backup) console.log('Previous plugin backed up to:', result.backup);
  console.log('AGY Monitor installed:', result.target);
}
