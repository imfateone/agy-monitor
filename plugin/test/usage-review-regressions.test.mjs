import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import fs, { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildConversationTelemetry, parseGenRow } from '../sidecars/agy_monitor/telemetry.mjs';
import { createAsyncUsageStatsCollector, createUsageStatsCollector, formatLocalYmd } from '../sidecars/agy_monitor/usage_stats.mjs';
import { renderSidebarHtml } from '../sidecars/agy_monitor/ui.mjs';
import { createQuotaFetcher, createTelemetryController } from '../sidecars/agy_monitor/server.mjs';

function varint(value) {
  let rest = value;
  const bytes = [];
  while (rest >= 128) {
    bytes.push((rest % 128) | 128);
    rest = Math.floor(rest / 128);
  }
  return Buffer.from([...bytes, rest]);
}
const int = (key, n) => Buffer.concat([varint(key * 8), varint(n)]);
const bytes = (key, ...parts) => {
  const data = Buffer.concat(parts.map(p => Buffer.from(p)));
  return Buffer.concat([varint(key * 8 + 2), varint(data.length), data]);
};

test('split retry usage is included once even when timing is absent', () => {
  const usage = bytes(4, int(2, 1500), int(5, 48500), int(9, 100), int(10, 300));
  const failed = bytes(17, bytes(2, int(2, 50000)), bytes(3, 'network EOF'));
  const success = bytes(17);
  const result = parseGenRow(0, bytes(1, usage, failed, success));
  assert.equal(result.uncached, 51500);
  assert.equal(result.cached, 48500);
  assert.equal(result.output, 400);
  assert.equal(result.thinking, 100);
  assert.equal(result.contextTokens, 50000);
  assert.equal(result.latestOutput, 400);
  const failedOnly = parseGenRow(0, bytes(1, usage, failed));
  assert.equal(failedOnly.uncached, 50000);
  assert.equal(failedOnly.output, 0);
});

const nowMs = new Date(2026, 5, 1, 12).getTime();
const today = formatLocalYmd(nowMs);

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'agy-usage-review-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const convDir = join(root, 'convs');
  mkdirSync(convDir);
  const cacheFile = join(root, 'cache.json');
  return { root, convDir, cacheFile, dbPath: join(convDir, 'example.db') };
}

function appendRows(dbPath, steps, usages) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);'
      + 'CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);');
    const step = db.prepare('INSERT INTO steps VALUES (?, ?, 3, ?)');
    for (const [idx, type] of steps) step.run(idx, type, bytes(1, int(1, nowMs / 1000 + idx)));
    const gen = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
    for (const [idx, linked, amount, ...timing] of usages) {
      const metadata = bytes(1, bytes(4, int(2, amount)), bytes(19, 'fixture'), bytes(21, 'Test'), ...timing);
      gen.run(idx, linked === null ? metadata : Buffer.concat([metadata, int(2, linked)]));
    }
  } finally {
    db.close();
  }
}

test('turn anchors are stable when later replies arrive; live and historical time agree', t => {
  const opts = fixture(t);
  const streamOnly = bytes(12, int(1, 2), int(2, 500000000));
  const ttftOnly = bytes(11, int(2, 750000000));
  appendRows(opts.dbPath, [[0, 15], [1, 14], [2, 15]], [
    [0, 0, 100], [1, 2, 200, streamOnly], [2, null, 55],
  ]);
  const first = buildConversationTelemetry(opts.dbPath);
  assert.equal(first.turns[0].total, 355);
  assert.equal(first.turns[0].modelSec, 2.5);
  appendRows(opts.dbPath, [[3, 14], [4, 15], [5, 14], [6, 15]], [
    [3, 4, 300, ttftOnly], [4, null, 45], [5, 6, 50],
  ]);
  const next = buildConversationTelemetry(opts.dbPath);
  assert.deepEqual(next.turns.map(turn => turn.total), [355, 345, 50]);
  assert.equal(next.tokens.total, 750);
  assert.equal(next.session.modelSec, 3.25);
  assert.equal(next.turns[1].modelBreakdown[0].modelSec, 0.75);
  const later = new Date(nowMs + 3 * 86400000);
  utimesSync(opts.dbPath, later, later);
  const day = createUsageStatsCollector(opts).readStats({ nowMs }).days[today];
  assert.equal(day.total, next.tokens.total);
  assert.equal(day.modelSec, next.session.modelSec);
  assert.equal(day.byModel.Test.modelSec, next.session.modelBreakdown[0].modelSec);
});

test('timezone changes and forced rescans keep archived data, including across restarts', t => {
  const opts = fixture(t);
  const live = join(opts.convDir, 'live.db');
  appendRows(opts.dbPath, [[1, 15]], [[0, 1, 800]]);
  appendRows(live, [[1, 15]], [[0, 1, 100]]);
  const initial = createUsageStatsCollector(opts).readStats({ nowMs });
  assert.equal(initial.days[today].total, 900);
  // Simulate a timezone/DST change and a conversation removed before the next refresh.
  const disk = JSON.parse(readFileSync(opts.cacheFile, 'utf8'));
  const previousTz = 'off=9999|tz=OldZone|iana=OldZone';
  disk.tz = previousTz;
  // Prove that the live database was rescanned, not just reused.
  disk.files['live.db'].days = {};
  writeFileSync(opts.cacheFile, JSON.stringify(disk));
  renameSync(opts.dbPath, join(opts.root, 'removed.db'));
  const collector = createUsageStatsCollector(opts);
  const updated = collector.readStats({ nowMs });
  assert.equal(updated.days[today].total, 900);
  assert.equal(updated.dbCount, 1);
  const saved = JSON.parse(readFileSync(opts.cacheFile, 'utf8'));
  assert.equal(saved.files['example.db'].archived, true);
  assert.equal(saved.files['example.db'].tz, previousTz);
  assert.notEqual(saved.tz, previousTz);
  assert.equal(collector.readStats({ nowMs, forceRefresh: true }).days[today].total, 900);
  assert.equal(createUsageStatsCollector(opts).readStats({ nowMs }).days[today].total, 900);
});

test('an older live cache uses corrected accounting even with an unchanged file stamp', t => {
  const opts = fixture(t);
  appendRows(opts.dbPath, [[1, 15]], [[0, 1, 800]]);
  createUsageStatsCollector(opts).readStats({ nowMs });
  const disk = JSON.parse(readFileSync(opts.cacheFile, 'utf8'));
  const entry = disk.files['example.db'];
  delete entry.accountingRevision;
  entry.days[today].Test.total = 400;
  writeFileSync(opts.cacheFile, JSON.stringify(disk));
  const current = createUsageStatsCollector(opts).readStats({ nowMs });
  assert.equal(current.days[today].total, 800);
  const saved = JSON.parse(readFileSync(opts.cacheFile, 'utf8'));
  assert.ok(saved.files['example.db'].accountingRevision > 0);
});

test('a failed scan preserves prior counts and a later refresh heals them', t => {
  const opts = fixture(t);
  appendRows(opts.dbPath, [[1, 15]], [[0, 1, 800]]);
  const collector = createUsageStatsCollector(opts);
  assert.equal(collector.readStats({ nowMs }).days[today].total, 800);
  renameSync(opts.dbPath, join(opts.root, 'saved.db'));
  writeFileSync(opts.dbPath, 'temporarily unreadable SQLite fixture');
  assert.equal(collector.readStats({ nowMs, forceRefresh: true }).days[today].total, 800);
  renameSync(opts.dbPath, join(opts.root, 'unreadable.db'));
  appendRows(opts.dbPath, [[1, 15]], [[0, 1, 950]]);
  assert.equal(collector.readStats({ nowMs }).days[today].total, 950);
});

test('a pending cache write retries even when the SQLite stamp is unchanged', t => {
  const opts = fixture(t);
  appendRows(opts.dbPath, [[1, 15]], [[0, 1, 800]]);
  const collector = createUsageStatsCollector(opts);
  collector.readStats({ nowMs });
  // Fail only the final replacement: an unreadable source must abort earlier.
  t.mock.method(fs, 'renameSync', () => { throw new Error('busy'); }, { times: 1 });
  appendRows(opts.dbPath, [[2, 15]], [[1, 2, 150]]);
  assert.equal(collector.readStats({ nowMs }).days[today].total, 950);
  assert.equal(JSON.parse(readFileSync(opts.cacheFile, 'utf8')).files['example.db'].days[today].Test.total, 800);
  collector.readStats({ nowMs });
  const saved = JSON.parse(readFileSync(opts.cacheFile, 'utf8'));
  assert.equal(saved.files['example.db'].days[today].Test.total, 950);
});

function hostFixture(t, fetch) {
  const env = process.env;
  process.env = {
    ...env, ANTIGRAVITY_LS_ADDRESS: 'localhost:43129', ANTIGRAVITY_CSRF_TOKEN: 'synthetic-test-token',
  };
  t.after(() => { process.env = env; });
  t.mock.method(globalThis, 'fetch', fetch);
}

const quotaResponse = (fraction = 0.8) => Response.json({
  groups: [{ displayName: 'Example', buckets: [{ window: '5h', remainingFraction: fraction }] }],
});

test('host quota distinguishes stale, expired and recovered readings without revision churn', async t => {
  let time = nowMs;
  let healthy = true;
  hostFixture(t, async () => healthy ? quotaResponse() : new Response(null, { status: 503 }));
  const getQuota = createQuotaFetcher({ now: () => time });
  const telemetry = createTelemetryController({ getQuota, readSettings: () => ({}), resolveLatest: () => '' });
  const read = () => telemetry('', true);
  const ready = await read();
  assert.equal(ready.quotaStatus, 'ready');
  time += 10000;
  await read();
  await new Promise(setImmediate);
  assert.equal((await read()).revision, ready.revision);
  const validAt = time;
  healthy = false;
  time += 10000;
  await read();
  await new Promise(setImmediate);
  const stale = await read();
  assert.notEqual(stale.revision, ready.revision);
  assert.equal(stale.quotaStatus, 'stale');
  assert.equal(stale.quotaLastSuccessAtMs, validAt);
  assert.deepEqual(stale.quotaGroups, ready.quotaGroups);
  time = validAt + 59000;
  await read();
  await new Promise(setImmediate);
  assert.equal((await read()).revision, stale.revision);
  time = validAt + 60000;
  const expired = await read();
  assert.equal(expired.quotaStatus, 'unavailable');
  assert.deepEqual(expired.quotaGroups, []);
  assert.notEqual(expired.revision, stale.revision);
  time += 10000;
  healthy = true;
  const recovered = await read();
  assert.equal(recovered.quotaStatus, 'ready');
  assert.equal(recovered.quotaLastSuccessAtMs, undefined);
  assert.deepEqual(recovered.quotaGroups, ready.quotaGroups);
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  assert.deepEqual((await read()).quotaGroups, []);
});

test('a late response cannot contaminate a different host session', async t => {
  let finish;
  let requests = 0;
  hostFixture(t, async () => {
    requests++;
    if (requests === 1) return new Promise(resolve => { finish = resolve; });
    return quotaResponse(0.3);
  });
  const getQuota = createQuotaFetcher();
  const previous = getQuota();
  const concurrent = getQuota();
  assert.equal(requests, 1);
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'different-fixture';
  const current = await getQuota();
  assert.equal(requests, 2);
  assert.equal(current.quotaGroups[0].buckets[0].remainingFraction, 0.3);
  finish(quotaResponse(0.9));
  assert.equal((await previous).quotaStatus, 'unavailable');
  assert.deepEqual((await concurrent).quotaGroups, []);
  assert.equal(await getQuota(), current);
});

test('sidebar labels stale host data, hides expired percentages and respects preferences', () => {
  const script = renderSidebarHtml().match(/<script>([\s\S]*)<\/script>/)[1]
    .split(/\bfunction refreshOverviewClocks\(\)/)[0];
  const render = vm.runInNewContext(script + '\n(data, language) => renderQuotaCard(data, I18N[language], language === "en")');
  const data = {
    quotaStatus: 'stale',
    quotaLastSuccessAtMs: nowMs,
    quotaGroups: [{ displayName: 'Example', buckets: [{ window: '5h', remainingFraction: 0.8 }] }],
  };
  assert.match(render(data, 'zh-CN'), /上次更新：.*80%/s);
  assert.match(render(data, 'en'), /Last updated:.*80%/s);
  const expired = render({ quotaStatus: 'unavailable', quotaGroups: [] }, 'zh-CN');
  assert.match(expired, /暂时无法读取模型配额/);
  assert.doesNotMatch(expired, /80%/);
  assert.equal(render({ ...data, prefs: { showQuotaInSidebar: false } }, 'en'), '');
  assert.equal(render({ ...data, cloudPaygo: true }, 'en'), '');
});

test('partial final counters are reconciled once and failed output never sets stream speed', t => {
  const usage = bytes(4, int(2, 1500), int(5, 48500), int(9, 100), int(10, 300));
  const failed = bytes(17, bytes(2, int(2, 50000)), bytes(3, 'network EOF'));
  const stream = bytes(12, int(1, 2));
  const attempt = (...fields) => bytes(17, bytes(2, ...fields));
  const result = (...fields) => parseGenRow(0, bytes(1, usage, failed, stream, attempt(...fields)));
  const partial = result(int(2, 1500));
  assert.equal(partial.uncached + partial.cached + partial.output, 100400);
  assert.equal(partial.latestOutput, 400);
  assert.equal(result(int(5, 0)).cached, 0);
  assert.equal(result(int(3, 0)).output, 0);
  assert.equal(result(int(3, 250)).latestOutput, 250);
  assert.equal(result(int(9, 75)).output, 375);
  assert.equal(result(int(10, 200)).output, 300);
  const retryOnly = parseGenRow(0, bytes(1, failed, stream, attempt(int(2, 300), int(3, 90))));
  assert.equal(retryOnly.uncached, 50300);
  assert.equal(retryOnly.latestOutput, 90);
  assert.equal(parseGenRow(0, bytes(1, usage, failed, stream)).latestOutput, 0);

  const opts = fixture(t);
  appendRows(opts.dbPath, [[1, 15]], [
    [0, 1, 1500, stream, failed, attempt(int(2, 1500), int(3, 250))],
    [1, 1, 800, stream, failed],
  ]);
  const live = buildConversationTelemetry(opts.dbPath);
  const history = createUsageStatsCollector(opts).readStats({ nowMs }).days[today];
  assert.equal(live.session.tps, 125);
  assert.equal(live.session.modelBreakdown[0].tps, 125);
  assert.equal(live.tokens.output, 250);
  assert.equal(history.output, 250);
  assert.equal(history.timedOutput, 250);
  assert.equal(history.timedModelSec, 2);
});

test('a named sidebar cannot borrow the last focused conversation while its database is absent', async t => {
  const { convDir } = fixture(t);
  const quota = { status: 'ready' };
  writeFileSync(join(convDir, 'focus.db'), '');
  const telemetry = createTelemetryController({
    convDir, resolveLatest: () => 'focus', readSettings: () => ({}),
    readSnapshot: () => ({ tokens: { total: 4321 } }),
    getQuota: async () => ({}), getCodexQuota: () => quota,
  });
  await telemetry('focus', { exact: true, focused: true });
  const empty = await telemetry('waiting');
  assert.equal(empty.conversationId, 'waiting');
  assert.equal(empty.tokens.total, 0);
  assert.equal(empty.codexQuota, quota);
  assert.equal((await telemetry('waiting', true)).codexQuota, null);
  assert.equal((await telemetry('')).conversationId, 'focus');
  assert.equal((await telemetry('')).tokens.total, 4321);
  writeFileSync(join(convDir, 'waiting.db'), '');
  assert.equal((await telemetry('waiting')).tokens.total, 4321);
});

test('unusable quota responses do not silently replace known percentages', async t => {
  let time = nowMs;
  let response = quotaResponse;
  let paygo = false;
  hostFixture(t, async url => url.pathname.endsWith('/GetUserStatus')
    ? (paygo ? Response.json({ userStatus: { userTier: { id: 'agy-business-paygo-tier' } } })
      : new Response(null, { status: 503 }))
    : response());
  const read = createQuotaFetcher({ now: () => time });
  const first = await read();
  for (const groups of [[null], [{}], [{ buckets: [null] }], [{ buckets: [{ remainingFraction: 'bad' }] }], []]) {
    time += 10000;
    response = () => Response.json({ groups });
    await read();
    await new Promise(setImmediate);
    const stale = await read();
    assert.equal(stale.quotaStatus, 'stale');
    assert.equal(stale.quotaLastSuccessAtMs, nowMs);
    assert.deepEqual(stale.quotaGroups, first.quotaGroups);
  }
  time += 10000;
  assert.equal((await read()).quotaStatus, 'unavailable');
  paygo = true;
  time += 10000;
  assert.deepEqual(await read(), { quotaStatus: 'ready', cloudPaygo: true, quotaGroups: [] });
  response = () => Response.json({ groups: [{ buckets: [{ resetTime: '2026-11-29T10:00:00Z' }] }] });
  const resetOnly = await createQuotaFetcher()();
  assert.equal(resetOnly.quotaStatus, 'ready');
  assert.equal(resetOnly.quotaGroups.length, 1);
});

test('cold archive I/O or format errors preserve the only copy and retry on the same collector', t => {
  const opts = fixture(t);
  appendRows(opts.dbPath, [[1, 15]], [[0, 1, 500]]);
  createUsageStatsCollector(opts).readStats({ nowMs });
  renameSync(opts.dbPath, join(opts.root, 'gone.db'));
  const original = readFileSync(opts.cacheFile, 'utf8');
  for (const code of ['EBUSY', 'EACCES']) {
    writeFileSync(opts.cacheFile, original);
    const collector = createUsageStatsCollector(opts);
    const read = t.mock.method(fs, 'readFileSync', () => { throw Object.assign(new Error(code), { code }); }, { times: 1 });
    assert.throws(() => collector.readStats({ nowMs }), { code });
    read.mock.restore();
    assert.equal(readFileSync(opts.cacheFile, 'utf8'), original);
    const restored = collector.readStats({ nowMs });
    assert.equal(restored.usageStatus, 'ready');
    assert.equal(restored.days[today].total, 500);
  }
  for (const broken of ['{', '{"version":99,"files":{}}', '{"version":4,"files":[]}', '{"version":4,"files":{"gone.db":null}}']) {
    const collector = createUsageStatsCollector(opts);
    writeFileSync(opts.cacheFile, broken);
    assert.throws(() => collector.readStats({ nowMs, forceRefresh: true }));
    assert.equal(readFileSync(opts.cacheFile, 'utf8'), broken);
    writeFileSync(opts.cacheFile, original);
    assert.equal(collector.readStats({ nowMs }).days[today].total, 500);
  }
});

test('a file disappearing during enumeration does not abort other scans or zero its history', t => {
  const opts = fixture(t);
  appendRows(opts.dbPath, [[1, 15]], [[0, 1, 500]]);
  createUsageStatsCollector(opts).readStats({ nowMs });
  appendRows(join(opts.convDir, 'live.db'), [[1, 15]], [[0, 1, 300]]);
  writeFileSync(join(opts.convDir, 'initializing.db'), '');
  const list = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', path => {
    const files = list(path);
    renameSync(opts.dbPath, join(opts.root, 'gone.db'));
    return [...files, 'also-gone.db'];
  }, { times: 1 });
  const result = createUsageStatsCollector(opts).readStats({ nowMs });
  assert.equal(result.usageStatus, 'ready');
  assert.equal(result.days[today].total, 800);
});

test('rebasing a pending write rescues local measurements and respects newer peer records', t => {
  const opts = fixture(t);
  const pending = join(opts.convDir, 'pending.db');
  const first = join(opts.convDir, 'first.db');
  const peer = join(opts.convDir, 'peer.db');
  const left = createUsageStatsCollector(opts);
  const right = createUsageStatsCollector(opts);
  appendRows(opts.dbPath, [[1, 15]], [[0, 1, 800]]);
  appendRows(pending, [[1, 15]], [[0, 1, 100]]);
  left.readStats({ nowMs });
  right.readStats({ nowMs });
  appendRows(opts.dbPath, [[2, 15]], [[1, 2, 150]]);
  appendRows(pending, [[2, 15]], [[1, 2, 300]]);
  appendRows(first, [[1, 15]], [[0, 1, 200]]);
  t.mock.method(fs, 'renameSync', () => { throw new Error('busy'); }, { times: 1 });
  assert.equal(left.readStats({ nowMs }).days[today].total, 1550);

  renameSync(first, join(opts.root, 'first.db'));
  renameSync(pending, join(opts.root, 'pending.db'));
  appendRows(opts.dbPath, [[3, 15]], [[2, 3, 500]]);
  appendRows(peer, [[1, 15]], [[0, 1, 50]]);
  assert.equal(right.readStats({ nowMs }).days[today].total, 1600);
  renameSync(peer, join(opts.root, 'peer.db'));
  renameSync(opts.dbPath, join(opts.root, 'example.db'));
  right.readStats({ nowMs });
  assert.equal(left.readStats({ nowMs }).days[today].total, 2100);
  const { files } = JSON.parse(readFileSync(opts.cacheFile, 'utf8'));
  assert.equal(files['example.db'].days[today].Test.total, 1450);
  assert.equal(files['pending.db'].days[today].Test.total, 400);
  assert.equal(files['first.db'].days[today].Test.total, 200);
  assert.equal(files['peer.db'].days[today].Test.total, 50);
  assert.equal(createUsageStatsCollector(opts).readStats({ nowMs }).days[today].total, 2100);
});

for (const peerChanged of [false, true]) {
  test('pending archive rebases by measurement, not null stamps: ' + (peerChanged ? 'new peer' : 'unchanged peer'), t => {
    const opts = fixture(t);
    const left = createUsageStatsCollector(opts);
    const right = createUsageStatsCollector(opts);
    const total = collector => collector.readStats({ nowMs }).days[today].total;
    const invalidate = () => {
      const stat = fs.statSync;
      const mock = t.mock.method(fs, 'statSync', (path, options) => {
        // Fail inside the scan, not the initial DB identity check.
        if (path === opts.dbPath && !options) throw new Error('busy');
        return stat(path, options);
      });
      try {
        assert.equal(right.readStats({ nowMs, forceRefresh: true }).usageStatus, 'stale');
      } finally {
        mock.mock.restore();
      }
      assert.equal(JSON.parse(readFileSync(opts.cacheFile, 'utf8')).files['example.db'].stamp, null);
    };
    appendRows(opts.dbPath, [[1, 15]], [[0, 1, 80]]);
    assert.equal(total(right), 80);
    invalidate();
    appendRows(opts.dbPath, [[2, 15]], [[1, 2, 15]]);
    t.mock.method(fs, 'renameSync', () => { throw new Error('busy'); }, { times: 1 });
    assert.equal(total(left), 95);
    if (peerChanged) {
      appendRows(opts.dbPath, [[3, 15]], [[2, 3, 12]]);
      assert.equal(total(right), 107);
      invalidate();
    }
    renameSync(opts.dbPath, join(opts.root, 'gone.db'));
    assert.equal(total(right), peerChanged ? 107 : 80);
    assert.equal(total(left), peerChanged ? 107 : 95);
    assert.equal(total(createUsageStatsCollector(opts)), peerChanged ? 107 : 95);
  });
}

test('a failed directory read after loading a peer archive invalidates the old aggregate', t => {
  const opts = fixture(t);
  const left = createUsageStatsCollector(opts);
  const right = createUsageStatsCollector(opts);
  appendRows(opts.dbPath, [[1, 15]], [[0, 1, 800]]);
  assert.equal(left.readStats({ nowMs }).days[today].total, 800);
  appendRows(opts.dbPath, [[2, 15]], [[1, 2, 150]]);
  assert.equal(right.readStats({ nowMs }).days[today].total, 950);
  t.mock.method(fs, 'readdirSync', () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); }, { times: 1 });
  const stale = left.readStats({ nowMs: nowMs + 10000 });
  assert.equal(stale.usageStatus, 'stale');
  assert.equal(stale.generatedAtMs, nowMs);
  assert.equal(stale.days[today].total, 800);
  const retry = left.readStats({ nowMs: nowMs + 20000 });
  assert.equal(retry.usageStatus, 'ready');
  assert.equal(retry.days[today].total, 950);
});

test('a separate collector process cannot commit during an in-progress archive replacement', t => {
  const opts = fixture(t);
  const mod = new URL('../sidecars/agy_monitor/usage_stats.mjs', import.meta.url);
  const code = `
    import { createUsageStatsCollector } from ${JSON.stringify(mod.href)};
    const { opts, nowMs } = JSON.parse(process.argv[1]);
    try {
      const result = createUsageStatsCollector(opts).readStats({ nowMs });
      console.log(result.days[result.todayYmd].total);
    } catch (error) {
      if (!/busy|locked/i.test(error.message)) throw error;
      console.log('locked');
    }
  `;
  const peer = () => spawnSync(process.execPath, ['--input-type=module', '-e', code, JSON.stringify({ opts, nowMs })], {
    encoding: 'utf8', windowsHide: true, timeout: 10000, env: { TZ: process.env.TZ, SystemRoot: process.env.SystemRoot },
  });
  appendRows(opts.dbPath, [[1, 15]], [[0, 1, 500]]);
  const collector = createUsageStatsCollector(opts);
  collector.readStats({ nowMs });
  appendRows(opts.dbPath, [[2, 15]], [[1, 2, 100]]);
  let concurrent;
  t.mock.method(fs, 'renameSync', (source, dest) => {
    concurrent = peer();
    return renameSync(source, dest);
  }, { times: 1 });
  assert.equal(collector.readStats({ nowMs }).days[today].total, 600);
  assert.equal(concurrent.status, 0, concurrent.stderr);
  assert.equal(concurrent.stdout.trim(), 'locked');
  renameSync(opts.dbPath, join(opts.root, 'gone.db'));
  const restarted = peer();
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.equal(restarted.stdout.trim(), '600');
});

test('read and worker failures keep the original snapshot time and never claim a fresh zero', async t => {
  const opts = fixture(t);
  const collector = createAsyncUsageStatsCollector({ ...opts, staleMs: 0 });
  try {
    appendRows(opts.dbPath, [[1, 15]], [[0, 1, 800]]);
    writeFileSync(opts.cacheFile, '{');
    await assert.rejects(collector.readStats({ nowMs }));
    assert.equal(readFileSync(opts.cacheFile, 'utf8'), '{');
    renameSync(opts.cacheFile, join(opts.root, 'invalid'));
    const good = await collector.readStats({ nowMs });
    assert.equal(good.usageStatus, 'ready');
    renameSync(opts.cacheFile, join(opts.root, 'saved'));
    mkdirSync(opts.cacheFile);
    appendRows(opts.dbPath, [[2, 15]], [[1, 2, 150]]);
    const stale = await collector.readStats({ nowMs: nowMs + 3600000 });
    assert.equal(stale.usageStatus, 'stale');
    assert.equal(stale.generatedAtMs, good.generatedAtMs);
    assert.equal(stale.days[today].total, 800);
    renameSync(opts.cacheFile, join(opts.root, 'blocker'));
    renameSync(join(opts.root, 'saved'), opts.cacheFile);
    const recovered = await collector.readStats({ nowMs: nowMs + 3610000 });
    assert.equal(recovered.usageStatus, 'ready');
    assert.equal(recovered.days[today].total, 950);
    t.mock.method(Worker.prototype, 'postMessage', () => { throw new Error('worker down'); }, { times: 1 });
    const offline = await collector.readStats({ nowMs: nowMs + 7200000 });
    assert.equal(offline.usageStatus, 'stale');
    assert.equal(offline.generatedAtMs, recovered.generatedAtMs);
    assert.equal(offline.days[today].total, 950);
    assert.equal((await collector.readStats({ nowMs: nowMs + 7210000 })).usageStatus, 'ready');
  } finally {
    await collector.close();
  }
});
