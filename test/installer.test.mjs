import test from 'node:test';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync,
  rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { installPlugin } from '../scripts/install-plugin.mjs';

const marker = '.update-in-progress';
function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'agy installer test-'));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  const source = join(base, 'plugin');
  const target = join(base, 'temporary plugins', 'agy-monitor');
  const backupRoot = join(base, 'backups');
  const add = (file, body) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, body);
  };
  const manifest = JSON.stringify({ name: 'agy-monitor' });
  add(join(source, 'plugin.json'), manifest);
  add(join(source, 'sidecars', 'agy_monitor', 'sidecar.json'), '{}');
  add(join(source, 'sidecars', 'agy_monitor', 'server.mjs'), 'export default 1;');
  const testFile = join(source, 'test', 'telemetry.test.mjs');
  add(testFile, 'import test from "node:test"; test("fixture", () => {});');
  const installOld = () => {
    add(join(target, 'plugin.json'), manifest);
    add(join(target, 'old.txt'), 'working version');
    add(join(target, 'sidecars', 'agy_monitor', 'node_modules', 'preserved.txt'), 'host');
  };
  return { base, source, target, backupRoot, testFile, add, installOld };
}

test('installer rejects unsafe and non-plugin destinations without changing existing data', t => {
  const f = fixture(t);
  f.add(join(f.target, 'unrelated.txt'), 'keep');
  for (const target of [f.target, f.source, join(f.source, 'subdir'), f.base, f.backupRoot, '', '  ']) {
    assert.throws(() => installPlugin({ ...f, target, skipTests: true }));
  }
  f.add(join(f.target, 'plugin.json'), '{"name":"different-plugin"}');
  assert.throws(() => installPlugin({ ...f, skipTests: true }), /Not an AGY/);
  assert.equal(readFileSync(join(f.target, 'unrelated.txt'), 'utf8'), 'keep');
  assert.equal(existsSync(f.backupRoot), false);
  assert.equal(existsSync(join(f.target, marker)), false);
});

test('installer restores an old plugin and unlocks both sides if publication fails', t => {
  const f = fixture(t);
  f.installOld();
  let renames = 0;
  assert.throws(() => installPlugin({ ...f, skipTests: true, rename(from, to) {
    assert.ok(existsSync(join(from, marker)));
    if (++renames === 2) throw new Error('mock swap failure');
    renameSync(from, to);
  } }), /mock swap failure/);
  assert.equal(renames, 2);
  assert.equal(readFileSync(join(f.target, 'old.txt'), 'utf8'), 'working version');
  assert.equal(existsSync(join(f.target, marker)), false);
  assert.deepEqual(readdirSync(dirname(f.target)), ['agy-monitor']);
});

test('successful upgrade keeps a backup and host dependencies and removes update locks', t => {
  const f = fixture(t);
  f.installOld();
  const { backup } = installPlugin({ ...f, skipTests: true });
  assert.equal(readFileSync(join(backup, 'old.txt'), 'utf8'), 'working version');
  assert.equal(existsSync(join(f.target, 'old.txt')), false);
  assert.equal(readFileSync(join(f.target, 'sidecars', 'agy_monitor', 'node_modules', 'preserved.txt'), 'utf8'), 'host');
  assert.equal(existsSync(join(f.target, marker)), false);
  assert.deepEqual(readdirSync(dirname(f.target)), ['agy-monitor']);
});

test('installer entry point rejects the wrong target, stages tests and keeps the live version on failure', t => {
  const f = fixture(t);
  mkdirSync(join(f.base, 'scripts'));
  for (const file of ['scripts/install-plugin.mjs', 'install.sh', 'install.ps1']) {
    copyFileSync(new URL('../' + file, import.meta.url), join(f.base, file));
  }
  const home = join(f.base, 'fake home');
  mkdirSync(home);
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.NODE_TEST_CONTEXT;
  const run = target => {
    const win = process.platform === 'win32';
    const tool = win ? 'powershell.exe' : 'bash';
    const args = win
      ? ['-NoProfile', '-NonInteractive', '-File', join(f.base, 'install.ps1'), '-NoShortcut', '-Target', target]
      : [join(f.base, 'install.sh'), '--target', target];
    const result = spawnSync(tool, args, { cwd: f.base, env, windowsHide: true, encoding: 'utf8', timeout: 45000 });
    if (result.error) throw result.error;
    return result;
  };
  f.add(join(f.target, 'unrelated.txt'), 'keep');
  assert.notEqual(run(f.target).status, 0);
  assert.equal(readFileSync(join(f.target, 'unrelated.txt'), 'utf8'), 'keep');
  const clean = join(f.base, 'temporary plugins', 'fresh');
  mkdirSync(clean);
  const success = run(clean);
  assert.equal(success.status, 0, success.stdout + success.stderr);
  assert.equal(existsSync(join(clean, 'plugin.json')), true);
  f.add(join(clean, 'old.txt'), 'working version');
  f.add(f.testFile, 'import test from "node:test"; test("fixture", () => { throw new Error("fixture failure"); });');
  const failure = run(clean);
  assert.notEqual(failure.status, 0);
  assert.match(failure.stdout + failure.stderr, /fixture failure/);
  assert.equal(readFileSync(join(clean, 'old.txt'), 'utf8'), 'working version');
  assert.equal(existsSync(join(clean, marker)), false);
  assert.equal(existsSync(join(home, '.gemini')), false);
});

function interruptFixture(f, phase) {
  // Only the fixture child exits abruptly; no signals or real install paths.
  const moduleUrl = new URL('../scripts/install-plugin.mjs', import.meta.url).href;
  const child = [
    "import fs from 'node:fs'; import { basename } from 'node:path'; import { syncBuiltinESMExports } from 'node:module';",
    'const phase = ' + JSON.stringify(phase) + ';',
    'const opts = ' + JSON.stringify({ source: f.source, target: f.target, backupRoot: f.backupRoot, skipTests: true }) + ';',
    "if (phase === 'staging') { const copy = fs.cpSync; fs.cpSync = (...args) => { copy(...args); process.exit(75); }; syncBuiltinESMExports(); }",
    'const { installPlugin } = await import(' + JSON.stringify(moduleUrl) + ');',
    'installPlugin({ ...opts, rename(from, to) {',
    "  if (phase === 'marked') process.exit(75);",
    '  fs.renameSync(from, to);',
    "  if (phase === 'between' && basename(from) === basename(opts.target)) process.exit(75);",
    "  if (basename(to) === basename(opts.target) && phase === 'committed') fs.unlinkSync(to + '/.update-in-progress');",
    '  if (basename(to) === basename(opts.target)) process.exit(75);',
    '}});',
  ].join('\n');
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', child], {
    cwd: f.base, windowsHide: true, encoding: 'utf8', timeout: 20000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 75, result.stderr);
  const mutex = join(dirname(f.target), '.agy-monitor.install-lock');
  const [id] = readdirSync(mutex);
  const work = join(mutex, id);
  const record = JSON.parse(readFileSync(join(work, 'owner.json'), 'utf8'));
  assert.equal(record.pid, result.pid);
  assert.equal(record.id, id);
  return { mutex, work, id };
}

for (const phase of ['staging', 'marked', 'between', 'published', 'committed', 'fresh']) {
  test('installer recovers an interrupted transaction: ' + phase, t => {
    const f = fixture(t);
    if (phase !== 'fresh') f.installOld();
    f.add(join(f.source, 'new.txt'), 'validated new plugin');
    const { mutex, work } = interruptFixture(f, phase);
    if (phase === 'between') {
      assert.equal(existsSync(f.target), false);
      assert.equal(readFileSync(join(work, 'previous', 'old.txt'), 'utf8'), 'working version');
    }
    // Fail the next validation deliberately to inspect which version was recovered.
    f.add(join(f.source, 'sidecars', 'agy_monitor', 'sidecar.json'), '{');
    assert.throws(() => installPlugin({ ...f, skipTests: true }), SyntaxError);
    const isNew = phase === 'committed' || phase === 'fresh';
    assert.equal(existsSync(join(f.target, 'new.txt')), isNew);
    assert.equal(existsSync(join(f.target, 'old.txt')), !isNew);
    assert.equal(existsSync(join(f.target, marker)), false);
    assert.equal(existsSync(mutex), false);
    assert.deepEqual(readdirSync(dirname(f.target)), ['agy-monitor']);
    if (phase !== 'staging' && phase !== 'fresh') {
      const [backup] = readdirSync(f.backupRoot);
      assert.equal(readFileSync(join(f.backupRoot, backup, 'old.txt'), 'utf8'), 'working version');
    }
    f.add(join(f.source, 'sidecars', 'agy_monitor', 'sidecar.json'), '{}');
    installPlugin({ ...f, skipTests: true });
    assert.equal(readFileSync(join(f.target, 'new.txt'), 'utf8'), 'validated new plugin');
  });
}

test('active owner, unknown lock and foreign marker are never removed', t => {
  const f = fixture(t);
  f.installOld();
  const { work } = interruptFixture(f, 'marked');
  const owner = join(work, 'owner.json');
  const saved = readFileSync(owner, 'utf8');
  writeFileSync(owner, JSON.stringify({ ...JSON.parse(saved), pid: process.pid }));
  assert.throws(() => installPlugin({ ...f, skipTests: true }), /in progress/);
  assert.equal(existsSync(join(f.target, marker)), true);
  writeFileSync(owner, saved);
  writeFileSync(join(f.target, marker), 'foreign');
  assert.throws(() => installPlugin({ ...f, skipTests: true }), /Unexpected update marker/);
  assert.equal(readFileSync(join(f.target, marker), 'utf8'), 'foreign');
  assert.equal(readFileSync(join(f.target, 'old.txt'), 'utf8'), 'working version');
  const other = fixture(t);
  other.installOld();
  const lock = join(dirname(other.target), '.agy-monitor.install-lock');
  mkdirSync(lock);
  assert.throws(() => installPlugin({ ...other, skipTests: true }), /inspect the lock/);
  assert.equal(existsSync(lock), true);
  assert.equal(readFileSync(join(other.target, 'old.txt'), 'utf8'), 'working version');
});

test('a conflicting destination after interruption keeps the only known previous version', t => {
  const f = fixture(t);
  f.installOld();
  const { work } = interruptFixture(f, 'between');
  f.add(join(f.target, 'unrelated.txt'), 'keep mine');
  assert.throws(() => installPlugin({ ...f, skipTests: true }), /inspect the lock/);
  assert.equal(readFileSync(join(f.target, 'unrelated.txt'), 'utf8'), 'keep mine');
  assert.equal(readFileSync(join(work, 'previous', 'old.txt'), 'utf8'), 'working version');
});

test('a late marker flush failure unlocks only the marker created by this installer', t => {
  const f = fixture(t);
  f.installOld();
  const live = join(f.target, marker);
  const sync = fs.fsyncSync;
  const mock = t.mock.method(fs, 'fsyncSync', fd => {
    if (existsSync(live)) throw new Error('mock marker flush error');
    return sync(fd);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => installPlugin({ ...f, skipTests: true }), /mock marker flush error/);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(existsSync(live), false);
  assert.equal(readFileSync(join(f.target, 'old.txt'), 'utf8'), 'working version');
  assert.deepEqual(readdirSync(dirname(f.target)), ['agy-monitor']);
  installPlugin({ ...f, skipTests: true });
  assert.equal(existsSync(live), false);
});

test('a concurrent marker created just before exclusive open survives EEXIST', t => {
  const f = fixture(t);
  f.installOld();
  const live = join(f.target, marker);
  const open = fs.openSync;
  const mock = t.mock.method(fs, 'openSync', (path, flags, ...args) => {
    if (flags === 'wx' && path === join(fs.realpathSync(f.target), marker)) writeFileSync(live, 'foreign');
    return open(path, flags, ...args);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => installPlugin({ ...f, skipTests: true }), { code: 'EEXIST' });
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(live, 'utf8'), 'foreign');
  assert.equal(readFileSync(join(f.target, 'old.txt'), 'utf8'), 'working version');
});
