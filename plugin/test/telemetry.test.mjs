import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCodexQuotaMonitor, normalizeCodexRateLimits, requestCodexRateLimits } from '../sidecars/agy_monitor/codex_quota.mjs';
import { fmtCompact, fmtDur, fmtExact, fmtPct, fmtTps, esc } from '../sidecars/agy_monitor/pb.mjs';
import { buildConversationTelemetry, createSnapshotCache, mergeIntervalsSec, parseGenRow } from '../sidecars/agy_monitor/telemetry.mjs';
import { normalizeSettings, createSettingsStore } from '../sidecars/agy_monitor/settings.mjs';
import { cacheExpiryDisplay, getMonitorDisplayScript, matchQuotaGroup, parseQuotaBuckets } from '../sidecars/agy_monitor/monitor_display.mjs';
import { buildRuntimeBundle, matchTurnBarsToCompleted, parseRelativeAgeMs, startMonitorInjector } from '../sidecars/agy_monitor/injector.mjs';
import { renderSidebarHtml } from '../sidecars/agy_monitor/ui.mjs';
import { createTelemetryController, EMPTY_DATA } from '../sidecars/agy_monitor/server.mjs';
import { ensureLoopbackNoProxy } from '../sidecars/agy_monitor/host_bridge.mjs';
import { startSelfReloadWatcher } from '../sidecars/agy_monitor/reload.mjs';
import { assignModelColors, createAsyncUsageStatsCollector, createUsageStatsCollector, estimateModelCost, formatLocalYmd } from '../sidecars/agy_monitor/usage_stats.mjs';

function varint(n) {
  const bytes = [];
  let v = BigInt(n);
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

function fieldVarint(fn, val) {
  return Buffer.concat([varint((fn << 3) | 0), varint(val)]);
}

function fieldBytes(fn, buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
  return Buffer.concat([varint((fn << 3) | 2), varint(b.length), b]);
}

function tsPb(sec, nano = 0) {
  const sInt = Math.trunc(sec);
  const nInt = Math.round((sec - sInt) * 1e9) + nano;
  return Buffer.concat([fieldVarint(1, sInt), fieldVarint(2, nInt)]);
}

function makeUsage({ uncached = 0, cached = 0, out = 0, think = 0 } = {}) {
  return Buffer.concat([
    fieldVarint(2, uncached),
    fieldVarint(5, cached),
    fieldVarint(3, out),
    ...(think > 0 ? [fieldVarint(9, think)] : []),
    fieldVarint(10, Math.max(0, out - think)),
  ]);
}

function makeGen({ stepIdxs, uncached, cached, out, think = 0, ttftSec, streamSec, model, modelId, breakdown, retries }) {
  const usage = makeUsage({ uncached, cached, out, think });
  const m10Parts = [fieldVarint(1, uncached + cached), fieldVarint(4, 512000)];
  if (breakdown) {
    const items = breakdown.map(([id, label, tok]) =>
      fieldBytes(1, Buffer.concat([fieldBytes(1, label), fieldVarint(2, id), fieldVarint(4, tok)]))
    );
    m10Parts.push(fieldBytes(3, Buffer.concat([...items, fieldVarint(2, uncached + cached)])));
  }
  const m9 = fieldBytes(10, Buffer.concat(m10Parts));
  const m1Parts = [
    fieldBytes(4, usage),
    fieldBytes(9, m9),
    fieldBytes(11, tsPb(ttftSec)),
    fieldBytes(12, tsPb(streamSec)),
    fieldBytes(19, modelId),
    fieldBytes(21, model),
  ];
  if (Array.isArray(retries)) {
    for (const r of retries) {
      const rParts = [];
      if (r.usage) rParts.push(fieldBytes(2, makeUsage(r.usage)));
      if (r.error) rParts.push(fieldBytes(3, r.error));
      m1Parts.push(fieldBytes(17, Buffer.concat(rParts)));
    }
  }
  return Buffer.concat([
    ...stepIdxs.map(s => fieldVarint(2, s)),
    fieldBytes(1, Buffer.concat(m1Parts)),
  ]);
}

test('formatters and relative timestamp parser handle monitor display rules', () => {
  assert.equal(fmtCompact(7_389_661), '7.4M');
  assert.equal(fmtCompact(159_725), '160K');
  assert.equal(fmtCompact(8600), '8.6K');
  assert.equal(fmtCompact(1520), '1.5K');
  assert.equal(fmtExact(159_725), '159,725');
  assert.equal(fmtDur(308, false), '5 分 8 秒');
  assert.equal(fmtDur(308, true), '5m 8s');
  assert.equal(fmtDur(2.4, false), '2.4 秒');
  assert.equal(fmtPct(99.4, 1), '99.4%');
  assert.equal(fmtPct(98.0, 1), '98%');
  assert.equal(fmtTps(206.7), '207 tok/s');
  assert.equal(esc('<a&"b">'), '&lt;a&amp;&quot;b&quot;&gt;');

  assert.equal(parseRelativeAgeMs('18分钟前'), 18 * 60_000);
  assert.equal(parseRelativeAgeMs('2 小时前'), 2 * 3_600_000);
  assert.equal(parseRelativeAgeMs('5m ago'), 5 * 60_000);
  assert.equal(parseRelativeAgeMs('刚刚'), 30_000);
  assert.equal(parseRelativeAgeMs('11月6日'), null);
});

test('mergeIntervalsSec deduplicates parallel tool calls', () => {
  const sec = mergeIntervalsSec([
    [1000, 5000],
    [2000, 7000],
    [10000, 13000],
  ]);
  assert.equal(sec, 9);
});

test('buildConversationTelemetry parses session, archived turns, error exclusion, and compaction breakdown reset', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-monitor-test-'));
  try {
    const dbPath = join(dir, 'conv.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE executor_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    `);

    const stepMeta = (startSec, endSec) => Buffer.concat([
      fieldBytes(1, tsPb(startSec)),
      ...(endSec ? [fieldBytes(8, tsPb(endSec))] : []),
    ]);

    // Turn 0 (steps 0..3, archived status=5, error step 17 excluded from toolSec)
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(0, 14, 5, stepMeta(1000));
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(1, 15, 5, stepMeta(1000, 1004));
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(2, 132, 5, stepMeta(1004, 1010));
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(3, 17, 5, stepMeta(1010, 1050));
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(4, 15, 5, stepMeta(1050, 1052));

    // Compaction checkpoint step (step_type=23) before Turn 1
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(5, 23, 3, stepMeta(1500, 1501));

    // Turn 1 (steps 6..7, status=3, no breakdown emitted yet after compaction)
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(6, 14, 3, stepMeta(2000));
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(7, 15, 3, stepMeta(2000, 2005));

    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(0, makeGen({
      stepIdxs: [1], uncached: 10000, cached: 0, out: 200, ttftSec: 2, streamSec: 2,
      model: 'Gemini 4 Hydrogen (XHigh)', modelId: 'gemini-4-hydrogen',
    }));
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, makeGen({
      stepIdxs: [4], uncached: 5000, cached: 195000, out: 300, ttftSec: 1, streamSec: 3,
      model: 'Gemini 4 Hydrogen (XHigh)', modelId: 'gemini-4-hydrogen',
      breakdown: [[1, 'System Prompt', 12000], [2, 'Tools', 6000], [7, 'Chat Messages', 182000]],
    }));
    // Post-compaction generation dropped context down to 22K without writing m10.3
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(2, makeGen({
      stepIdxs: [7], uncached: 2000, cached: 20000, out: 250, ttftSec: 3, streamSec: 2,
      model: 'Gemini 4 Hydrogen (XHigh)', modelId: 'gemini-4-hydrogen',
    }));
    db.close();

    const res = buildConversationTelemetry(dbPath);
    assert.equal(res.session.turnsCount, 2);
    assert.equal(res.session.stepsCount, 8);
    assert.equal(res.session.mainStepsCount, 8);
    assert.equal(res.session.subagentStepsCount, 0);
    assert.equal(res.session.compactionsCount, 1);
    assert.equal(res.session.subagentCount, 0);
    assert.equal(res.session.modelSec, 13);
    assert.equal(res.session.toolSec, 6);
    assert.equal(res.context.usedTokens, 22000);
    // Pre-compaction 200K breakdown must NOT leak into post-compaction 22K context!
    assert.equal(res.context.categories.length, 2);
    assert.equal(res.context.categories[0].key, 'cached');
    assert.equal(res.context.categories[0].tokens, 20000);
    assert.equal(res.context.categories[1].key, 'uncached');
    assert.equal(res.context.categories[1].tokens, 2000);
    assert.equal(res.context.breakdownTotal, 22000);

    assert.equal(res.turns.length, 2);
    assert.equal(res.turns[0].completed, true);
    assert.equal(res.turns[0].hasReply, true);
    assert.equal(res.turns[0].stepsCount, 6);
    assert.equal(res.turns[0].compactionsCount, 1);
    assert.equal(res.turns[0].modelSec, 8);
    assert.equal(res.turns[0].toolSec, 6);
    assert.equal(res.turns[0].avgTtftSec, 1.5);
    assert.equal(res.turns[0].tps, 100);
    assert.equal('_ttftSum' in res.turns[0], false);
    assert.equal(res.turns[1].completed, true);
    assert.equal(res.turns[1].stepsCount, 2);
    assert.equal(res.turns[1].compactionsCount, 0);
    assert.equal(res.turns[1].modelSec, 5);
    assert.equal(res.turns[1].toolSec, 0);
    assert.equal(res.turns[1].avgTtftSec, 3);
    assert.equal(res.turns[1].tps, 125);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('buildConversationTelemetry aggregates multi-model turns, nested/compaction subagents, and cache invalidation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-monitor-subagent-'));
  try {
    const mainId = '11111111-1111-4111-8111-111111111111';
    const childId = '22222222-2222-4222-8222-222222222222';
    const grandId = '33333333-3333-4333-8333-333333333333';
    const compChildId = '44444444-4444-4444-8444-444444444444';
    const swarmA = '55555555-5555-4555-8555-555555555555';
    const swarmB = '66666666-6666-4666-8666-666666666666';

    const stepMeta = (startSec, endSec, toolName = '') => Buffer.concat([
      fieldBytes(1, tsPb(startSec)),
      ...(toolName ? [fieldBytes(4, Buffer.concat([fieldBytes(1, 'call_1'), fieldBytes(2, toolName)]))] : []),
      ...(endSec ? [fieldBytes(8, tsPb(endSec))] : []),
    ]);
    const invokePayload = (id, role, type) => fieldBytes(140, fieldBytes(2, fieldBytes(3, fieldBytes(9, fieldBytes(5, Buffer.concat([
      fieldBytes(1, id),
      fieldBytes(2, role),
      fieldBytes(3, type),
    ]))))));
    const swarmMultiPayload = (ids) => fieldBytes(140, Buffer.from(ids.join(' '), 'utf8'));
    const compactionPayload = (entries) => fieldBytes(30, Buffer.concat(
      entries.map(([id, role, type]) => fieldBytes(20, Buffer.concat([
        fieldBytes(4, Buffer.concat([fieldBytes(1, type), fieldBytes(2, role)])),
        fieldBytes(5, fieldBytes(1, id)),
      ])))
    ));
    const initDb = (dbPath) => {
      const d = new DatabaseSync(dbPath);
      d.exec(`
        PRAGMA journal_mode=WAL;
        CREATE TABLE trajectory_meta (trajectory_id text PRIMARY KEY, cascade_id text);
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
        CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
        CREATE TABLE executor_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      `);
      return d;
    };

    // Grandchild DB (adds an active streaming step + cycle reference back to mainId!)
    const gDb = initDb(join(dir, `${grandId}.db`));
    gDb.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run('gc-traj', grandId);
    gDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(0, 15, 3, stepMeta(1006, 1008), null);
    gDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(1, 132, 1, stepMeta(1007, 1009, 'invoke_subagent'), invokePayload(mainId, 'CycleBack', 'self'));
    gDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(0, makeGen({
      stepIdxs: [0], uncached: 200, cached: 800, out: 100, ttftSec: 1, streamSec: 1,
      model: 'Gemini 4 Flash', modelId: 'gemini-4-flash',
    }));
    gDb.close();

    // Child DB spawned by invoke_subagent in Turn 0; overlaps main tool interval [1004..1010] -> [1005..1012]
    const cDb = initDb(join(dir, `${childId}.db`));
    cDb.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run('ch-traj', childId);
    cDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(0, 15, 3, stepMeta(1005, 1007), null);
    cDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(1, 132, 3, stepMeta(1005, 1012, 'invoke_subagent'), invokePayload(grandId, 'Grand Helper', 'research'));
    cDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(0, makeGen({
      stepIdxs: [0], uncached: 500, cached: 1500, out: 200, ttftSec: 2, streamSec: 2,
      model: 'Orchestrator (Neon)', modelId: 'gemini-pro-orchestrator-neon',
    }));
    cDb.close();

    // Extra subagent only recorded inside compaction step_type=23 f30.20 (no direct step_payload on launch step)
    const fDb = initDb(join(dir, `${compChildId}.db`));
    fDb.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run('fc-traj', compChildId);
    fDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(0, 15, 5, stepMeta(1020, 1022), null);
    fDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(0, makeGen({
      stepIdxs: [0], uncached: 100, cached: 400, out: 50, ttftSec: 1, streamSec: 1,
      model: 'Gemini 4 Hydrogen (High)', modelId: 'gemini-4-hydrogen-tiered-high',
    }));
    fDb.close();

    // Two swarm workers spawned by Turn 1 (discovered via multi-UUID fallback without f140.2.3.9.5)
    for (const [wid, st, tokOut] of [[swarmA, 3, 200], [swarmB, 1, 300]]) {
      const sDb = initDb(join(dir, `${wid}.db`));
      sDb.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run(`sw-${wid.slice(0, 4)}`, wid);
      sDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(0, 15, st, stepMeta(2001, 2002), null);
      sDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(0, makeGen({
        stepIdxs: [0], uncached: tokOut, cached: 0, out: 50, ttftSec: 1, streamSec: 1,
        model: 'Gemini 4 Flash', modelId: 'gemini-4-flash',
      }));
      sDb.close();
    }

    // Main DB: Turn 0 uses Neon x1 + Hydrogen x2, launches Child, triggers compaction checkpoint; Turn 1 after compaction launches swarm x2
    const mainPath = join(dir, `${mainId}.db`);
    const mDb = initDb(mainPath);
    mDb.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run('main-traj', mainId);
    mDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(0, 14, 3, stepMeta(1000), null);
    mDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(1, 15, 3, stepMeta(1000, 1002), null);
    mDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(2, 132, 3, stepMeta(1004, 1010, 'invoke_subagent'), invokePayload(childId, 'Code Reviewer', 'research'));
    mDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(3, 15, 3, stepMeta(1010, 1012), null);
    mDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(4, 15, 3, stepMeta(1012, 1014), null);
    mDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(5, 23, 3, stepMeta(1030, 1031), compactionPayload([
      [childId, 'Code Reviewer', 'research'],
      [compChildId, 'Art Backup', 'image-generator'],
    ]));
    mDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(6, 14, 3, stepMeta(2000), null);
    mDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(7, 15, 3, stepMeta(2000, 2003), null);
    mDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(8, 132, 3, stepMeta(2001, 2002, 'swarm'), swarmMultiPayload([swarmA, swarmB]));

    mDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(0, makeGen({
      stepIdxs: [1], uncached: 10000, cached: 0, out: 200, ttftSec: 1, streamSec: 1,
      model: 'Gemini 4 Neon (XHigh)', modelId: 'gemini-4-neon',
    }));
    mDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, makeGen({
      stepIdxs: [3], uncached: 1000, cached: 10000, out: 150, ttftSec: 2, streamSec: 2,
      model: 'Gemini 4 Hydrogen (XHigh)', modelId: 'gemini-4-hydrogen',
    }));
    mDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(2, makeGen({
      stepIdxs: [4], uncached: 1000, cached: 11000, out: 250, ttftSec: 2, streamSec: 2,
      model: 'Gemini 4 Hydrogen (XHigh)', modelId: 'gemini-4-hydrogen',
    }));
    mDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(3, makeGen({
      stepIdxs: [7], uncached: 3000, cached: 17000, out: 400, ttftSec: 1, streamSec: 2,
      model: 'Gemini 4 Hydrogen (XHigh)', modelId: 'gemini-4-hydrogen',
    }));
    mDb.close();

    const cache = createSnapshotCache(buildConversationTelemetry);
    const snap1 = cache.read(mainPath);
    assert.equal(snap1.session.compactionsCount, 1);
    assert.equal(snap1.session.subagentCount, 5); // child + grand + compChild + swarmA + swarmB
    assert.equal(snap1.session.mainStepsCount, 9);
    assert.equal(snap1.session.subagentStepsCount, 7); // 2 + 2 + 1 + 1 + 1
    assert.equal(snap1.session.stepsCount, 16);
    assert.equal(snap1.session.isStreaming, true); // propagated from grandchild & swarmB

    // Tokens roll up main + subagents while context strictly reflects main DB
    const expectedMainTok = 10200 + 11150 + 12250 + 20400; // 54,000
    const expectedSubTok = 2200 + 1100 + 550 + 250 + 350; // 4,450
    assert.equal(snap1.tokens.mainTotal, expectedMainTok);
    assert.equal(snap1.tokens.subagentTotal, expectedSubTok);
    assert.equal(snap1.tokens.total, expectedMainTok + expectedSubTok);
    assert.equal(snap1.context.usedTokens, 20000);

    // Merged tool intervals: Turn 0 [1004..1010] | [1005..1012] | [1007..1009] => 8s; Turn 1 [2001..2002] => 1s => 9s total
    assert.equal(snap1.session.toolSec, 9);

    // Turn 0 is historical (Turn 1 exists), so even if grandchild is active, Turn 0 stays completed=true!
    const t0 = snap1.turns[0];
    assert.equal(t0.compactionsCount, 1);
    assert.equal(t0.subagentCount, 3); // Child, grandchild, and the child recovered from compaction.
    assert.equal(t0.subagentTokens, 3850);
    assert.equal(t0.subagentSteps, 5);
    assert.equal(t0.stepsCount, 11);
    assert.equal(t0.completed, true);

    // Latest Turn 1 DOES wait for its active swarm worker (swarmB)
    const t1 = snap1.turns[1];
    assert.equal(t1.subagentCount, 2);
    assert.equal(t1.subagentTokens, 600);
    assert.equal(t1.completed, false);
    assert.deepEqual(
      t0.modelBreakdown.map(m => [m.model, m.reqCount]),
      [
        ['Gemini 4 Neon (XHigh)', 1],
        ['Gemini 4 Hydrogen (XHigh)', 2],
        ['Orchestrator (Neon)', 1],
        ['Gemini 4 Hydrogen (High)', 1],
        ['Gemini 4 Flash', 1],
      ],
    );
    const t0Hydrogen = t0.modelBreakdown.find(m => m.model === 'Gemini 4 Hydrogen (XHigh)');
    assert.equal(t0Hydrogen.total, 23400);
    assert.equal(t0Hydrogen.uncached, 2000);
    assert.equal(t0Hydrogen.cached, 21000);
    assert.equal(t0Hydrogen.output, 400);
    assert.ok(Math.abs(t0Hydrogen.cacheHitPct - (21000 / 23000) * 100) < 1e-9);
    assert.equal(t0Hydrogen.modelSec, 8);
    assert.equal(t0Hydrogen.avgTtftSec, 2);
    assert.equal(t0Hydrogen.tps, 100);
    assert.equal('_ttftSum' in t0Hydrogen, false);

    const sessHydrogen = snap1.session.modelBreakdown.find(m => m.model === 'Gemini 4 Hydrogen (XHigh)');
    assert.equal(sessHydrogen.reqCount, 3);
    assert.equal(sessHydrogen.total, 43800);
    assert.ok(Math.abs(sessHydrogen.cacheHitPct - (38000 / 43000) * 100) < 1e-9);
    assert.equal(sessHydrogen.modelSec, 11);
    assert.ok(Math.abs(sessHydrogen.avgTtftSec - (5 / 3)) < 1e-9);
    assert.ok(Math.abs(sessHydrogen.tps - (800 / 6)) < 1e-9);
    assert.equal(
      snap1.session.modelBreakdown.reduce((sum, m) => sum + m.total, 0),
      snap1.tokens.total,
    );

    // Cache hit returns identical ref when nothing changed
    assert.equal(cache.read(mainPath), snap1);

    // Transient SQLite lock on a child DB preserves snap1 instead of dropping/caching partial data!
    const lockDb = new DatabaseSync(join(dir, `${grandId}.db`));
    lockDb.exec('BEGIN EXCLUSIVE; UPDATE steps SET status=1 WHERE idx=0;');
    const snapDuringLock = cache.read(mainPath);
    assert.equal(snapDuringLock, snap1);
    lockDb.exec('ROLLBACK;');
    lockDb.close();

    // Once child & swarm worker finish, cache invalidates cleanly and reflects completed=true
    for (const [id, stepIdx] of [[grandId, 1], [swarmB, 0]]) {
      const wd = new DatabaseSync(join(dir, `${id}.db`));
      wd.prepare('UPDATE steps SET status=3 WHERE idx=?').run(stepIdx);
      wd.close();
    }
    const snap2 = cache.read(mainPath);
    assert.notEqual(snap2, snap1);
    assert.equal(snap2.session.isStreaming, false);
    assert.equal(snap2.turns[1].completed, true);

    // Reused agents can accumulate usage after the main conversation advances.
    const reused = new DatabaseSync(join(dir, `${childId}.db`));
    reused.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(2, 15, 3, stepMeta(2003, 2005), null);
    reused.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, makeGen({
      stepIdxs: [2], uncached: 300, cached: 50, out: 50, ttftSec: 1, streamSec: 1,
      model: 'Orchestrator (Neon)', modelId: 'gemini-pro-orchestrator-neon',
    }));
    reused.close();
    const snap3 = cache.read(mainPath);
    assert.equal(snap3.turns[0].subagentTokens, 3850);
    assert.equal(snap3.turns[1].subagentTokens, 1000);
    assert.equal(snap3.turns[1].subagents.find(x => x.id === childId).totalTokens, 400);
    assert.equal(snap3.tokens.subagentTotal, expectedSubTok + 400);
    assert.equal(snap3.cacheActivity.atMs, 2003000);
    assert.equal(snap3.cacheActivity.status, 'hit');
    assert.equal(snap3.cacheActivity.modelId, 'gemini-4-hydrogen');

    const mainWriter = new DatabaseSync(mainPath);
    try {
      const insertStep = mainWriter.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)');
      const insertGen = mainWriter.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
      insertStep.run(9, 15, 3, stepMeta(2010, 2011), null);
      insertGen.run(4, makeGen({
        stepIdxs: [9], uncached: 2000, cached: 1000, out: 200, ttftSec: 1, streamSec: 1,
        model: 'Claude Sonnet 4.6', modelId: 'claude-sonnet-4-6',
      }));
      assert.equal(cache.read(mainPath).cacheActivity.atMs, 2011000);

      insertStep.run(10, 15, 3, stepMeta(2020, 2021), null);
      insertGen.run(5, makeGen({
        stepIdxs: [10], uncached: 10000, cached: 0, out: 200, ttftSec: 1, streamSec: 1,
        model: 'Gemini 4 Hydrogen (XHigh)', modelId: 'gemini-4-hydrogen',
      }));
      const afterMiss = cache.read(mainPath);
      assert.equal(afterMiss.cacheActivity.atMs, 2021000);
      assert.equal(afterMiss.cacheActivity.lastHitAtMs, 2003000);
      assert.equal(afterMiss.cacheActivity.cachedTokens, 0);
      assert.equal(afterMiss.cacheActivity.status, 'miss');

      insertGen.run(6, makeGen({
        stepIdxs: [999], uncached: 2000, cached: 700, out: 200, ttftSec: 1, streamSec: 1,
        model: 'Gemini 4 Hydrogen (XHigh)', modelId: 'gemini-4-hydrogen',
      }));
      const missingTime = cache.read(mainPath).cacheActivity;
      assert.equal(missingTime.cachedTokens, 700);
      assert.equal(missingTime.atMs, null);
    } finally { mainWriter.close(); }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('swarm preserves mixed and late worker references, deep descendants, and older compactions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-monitor-swarm-'));
  const id = n => 'abcdefab-1234-4123-8123-' + String(n).padStart(12, '0');
  const worker = n => fieldBytes(2, fieldBytes(3, fieldBytes(9, fieldBytes(5, fieldBytes(1, id(n))))));
  const compact = n => fieldBytes(30, fieldBytes(20, fieldBytes(5, fieldBytes(1, id(n)))));
  const stepMeta = (time, tool) => Buffer.concat([fieldBytes(1, tsPb(time)), ...(tool ? [fieldBytes(4, fieldBytes(2, tool))] : [])]);
  const gen = (idx, count) => makeGen({ stepIdxs: [idx], uncached: count, cached: 0, out: 0, ttftSec: 1, streamSec: 1, model: 'Model', modelId: 'model' });
  function addDb(n, rows, tokens = 0, trajectoryId = id(n)) {
    const path = join(dir, id(n) + '.db');
    const db = new DatabaseSync(path);
    try {
      db.exec(`
        CREATE TABLE trajectory_meta(trajectory_id TEXT,cascade_id TEXT);
        CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,status INTEGER,metadata BLOB,step_payload BLOB);
        CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB);
      `);
      db.prepare('INSERT INTO trajectory_meta VALUES (?,?)').run(trajectoryId, id(n));
      const insert = db.prepare('INSERT INTO steps VALUES (?,?,?,?,?)');
      for (const row of rows) insert.run(...row);
      if (tokens) db.prepare('INSERT INTO gen_metadata VALUES (?,?)').run(0, gen(1, tokens));
      return path;
    } finally { db.close(); }
  }
  try {
    const root = addDb(1, [
      [0, 14, 3, stepMeta(1000), null],
      [1, 15, 3, stepMeta(1000), null],
      [2, 132, 3, stepMeta(1001, 'swarm'), fieldBytes(140, Buffer.concat([fieldBytes(8, id(9) + ' ' + id(3)), worker(2)]))],
      [3, 23, 3, stepMeta(1005), compact(8)],
      [4, 23, 3, stepMeta(1010), null],
    ]);
    addDb(2, [[1, 15, 3, stepMeta(1002), null]], 10);
    addDb(8, [[1, 15, 3, stepMeta(1004), null]], 40);
    const cache = createSnapshotCache(buildConversationTelemetry);
    assert.equal(cache.read(root).tokens.subagentTotal, 50);

    for (let n = 3; n <= 7; n++) {
      addDb(n, [
        [1, 15, n === 7 ? 1 : 3, stepMeta(1003), null],
        [2, 132, 3, stepMeta(1003, 'swarm'), fieldBytes(140, worker(n === 7 ? 1 : n + 1))],
      ], 20, n === 3 ? id(9) : id(n));
    }
    const snap = cache.read(root);
    assert.equal(snap.session.subagentCount, 7);
    assert.equal(snap.tokens.subagentTotal, 150);
    assert.equal(snap.turns[0].subagentTokens, 150);
    assert.equal(snap.session.isStreaming, true);
    assert.equal(snap.turns[0].completed, false);
    assert.equal(snap.subagents.find(x => x.id === id(7)).depth, 5);

    let writeOnce = true;
    const interleaved = createSnapshotCache((path, track, readChild) => {
      const data = buildConversationTelemetry(path, track, readChild);
      if (writeOnce) {
        writeOnce = false;
        const child = new DatabaseSync(join(dir, id(2) + '.db'));
        try { child.prepare('UPDATE gen_metadata SET data=? WHERE idx=0').run(gen(1, 25)); }
        finally { child.close(); }
      }
      return data;
    });
    assert.equal(interleaved.read(root).tokens.subagentTotal, 150);
    assert.equal(interleaved.read(root).tokens.subagentTotal, 165);
    assert.equal(interleaved.read(root).tokens.subagentTotal, 165);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

function createSwarmFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-monitor-swarm-regression-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const id = n => 'fedcbaab-4321-4321-8321-' + String(n).padStart(12, '0');
  const invoke = n => fieldBytes(140, fieldBytes(2, fieldBytes(3, fieldBytes(9, fieldBytes(5, fieldBytes(1, id(n)))))));
  const swarmResult = (n, name) => fieldBytes(10, fieldBytes(4, Buffer.concat([fieldBytes(1, id(n)), fieldBytes(2, name)])));
  const spawn = n => fieldBytes(140, fieldBytes(2, fieldBytes(3, swarmResult(n, 'worker-' + n))));
  const compact = n => fieldBytes(30, fieldBytes(20, fieldBytes(5, fieldBytes(1, id(n)))));

  function addDb(n, rows, usage = [], trajectoryId = id(n)) {
    const path = join(dir, id(n) + '.db');
    const db = new DatabaseSync(path);
    try {
      db.exec(`
        CREATE TABLE trajectory_meta(trajectory_id TEXT, cascade_id TEXT);
        CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
        CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);
      `);
      db.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run(trajectoryId, id(n));
      const insertStep = db.prepare('INSERT INTO steps VALUES (?, ?, 3, ?, ?)');
      for (const [idx, kind, time, payload = null] of rows) {
        const isTool = typeof kind === 'string';
        const metadata = Buffer.concat([
          ...(time == null ? [] : [fieldBytes(1, tsPb(time))]),
          ...(isTool ? [fieldBytes(4, fieldBytes(2, kind))] : []),
        ]);
        insertStep.run(idx, isTool ? 132 : kind, metadata, payload);
      }
      const insertGen = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
      for (const [idx, [step, uncached]] of usage.entries()) {
        insertGen.run(idx, makeGen({ stepIdxs: [step], uncached, cached: 0, out: 0, ttftSec: 1, streamSec: 1, model: 'Model', modelId: 'model' }));
      }
    } finally { db.close(); }
    return path;
  }
  return { addDb, id, invoke, spawn, swarmResult, compact };
}

test('shared Swarm references preserve earlier rounds and propagate them to untimed descendants', (t) => {
  const { addDb, id, invoke, spawn, compact } = createSwarmFixture(t);
  const root = addDb(1, [
    [0, 14, 1000],
    [1, 'swarm', 1001, spawn(2)],
    [2, 23, 1007, compact(6)],
    [3, 15, 1010],
    [4, 14, 1020],
    [5, 'invoke_subagent', 1021, invoke(4)],
    [6, 'swarm', 1022, spawn(6)],
    [7, 15, 1035],
  ], [[3, 1000], [7, 100]]);
  addDb(2, [[0, 15, 1002], [1, 'invoke_subagent', 1003, invoke(3)]], [[0, 100]]);
  addDb(3, [[0, 15, 1003], [1, 'invoke_subagent', 1004, invoke(4)]], [[0, 75]]);
  addDb(4, [[0, 15, 1005], [1, 'invoke_subagent', null, invoke(5)], [2, 15, 1030]], [[0, 400], [2, 50]]);
  addDb(5, [[0, 15, null]], [[0, 60]]);
  addDb(6, [[0, 15, 1006]], [[0, 25]]);

  const data = buildConversationTelemetry(root);
  assert.equal(data.session.subagentCount, 5);
  assert.equal(data.tokens.subagentTotal, 710);
  assert.deepEqual(data.turns.map(turn => turn.subagentTokens), [660, 50]);
  assert.deepEqual(data.turns.map(turn => turn.total), [1660, 150]);
  assert.equal(data.subagents.find(child => child.id === id(4)).turnIndex, 0);
  assert.equal(data.turns[0].subagents.find(child => child.id === id(5)).totalTokens, 60);
  assert.equal(data.turns[0].subagents.find(child => child.id === id(6)).totalTokens, 25);
});

test('Swarm counts structured workers and legacy ID lists without taking IDs from prose or paths', (t) => {
  const { addDb, id, swarmResult } = createSwarmFixture(t);
  const reply = Buffer.concat([
    fieldBytes(1, 'See another conversation ' + id(4)),
    fieldBytes(3, swarmResult(2, 'probe-worker')),
    fieldBytes(7, 'file:///brain/' + id(5) + '/output.txt'),
  ]);
  const payload = fieldBytes(140, Buffer.concat([
    fieldBytes(1, 'Request mentioning ' + id(4)),
    fieldBytes(2, reply),
    fieldBytes(8, id(3)),
    fieldBytes(8, 'Unrelated: ' + id(5)),
  ]));
  const root = addDb(1, [[0, 14, 1000], [1, 'swarm', 1001, payload], [2, 15, 1010]]);
  addDb(2, [[0, 15, 1002]], [[0, 100]]);
  addDb(3, [[0, 15, 1003]], [[0, 200]]);
  addDb(4, [[0, 15, 990]], [[0, 300]]);
  addDb(5, [[0, 15, 990]], [[0, 400]]);

  const data = buildConversationTelemetry(root);
  assert.deepEqual(data.subagents.map(child => child.id), [id(2), id(3)]);
  assert.equal(data.subagents[0].role, 'probe-worker');
  assert.equal(data.tokens.subagentTotal, 300);
  assert.equal(data.turns[0].subagentTokens, 300);
});

test('trajectory aliases resolve after metadata changes and require a unique database', (t) => {
  const { addDb, id, spawn } = createSwarmFixture(t);
  const root = addDb(1, [[0, 14, 1000], [1, 'swarm', 1001, spawn(99)], [2, 15, 1010]]);
  const worker = addDb(2, [[0, 15, 1002]], [[0, 175]]);
  const cache = createSnapshotCache(buildConversationTelemetry);
  const initial = cache.read(root);
  assert.equal(initial.tokens.subagentTotal, 0);

  const db = new DatabaseSync(worker);
  try { db.prepare('UPDATE trajectory_meta SET trajectory_id=?').run(id(99)); }
  finally { db.close(); }
  const resolved = cache.read(root);
  assert.equal(resolved.tokens.subagentTotal, 175);
  assert.deepEqual(resolved.subagents.map(child => child.id), [id(2)]);
  assert.equal(cache.read(root), resolved);

  addDb(3, [[0, 15, 1004]], [[0, 200]], id(99));
  assert.equal(cache.read(root).tokens.subagentTotal, 0);
  addDb(99, [[0, 15, 1005]], [[0, 225]]);
  assert.equal(cache.read(root).tokens.subagentTotal, 225);
});

test('cache activity prefers the end of the call and waits for observed usage after compaction', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-monitor-cache-timing-'));
  const path = join(dir, 'main.db');
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,status INTEGER,metadata BLOB);
      CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB);
    `);
    const step = db.prepare('INSERT INTO steps VALUES (?,?,?,?)');
    const gen = db.prepare('INSERT INTO gen_metadata VALUES (?,?)');
    const meta = (start, end) => Buffer.concat([fieldBytes(1, tsPb(start)), ...(end ? [fieldBytes(8, tsPb(end))] : [])]);
    const usage = (stepIdxs, cached, ttftSec = 20, streamSec = 80) => makeGen({
      stepIdxs, uncached: 5000, cached, out: 200, ttftSec, streamSec,
      model: 'Gemini 4 Neon (High)', modelId: 'gemini-4-neon',
    });
    const read = () => buildConversationTelemetry(path);
    step.run(0, 14, 3, meta(1000));
    step.run(1, 15, 3, meta(1000, 1100));
    step.run(2, 15, 3, meta(1001, 1120));
    gen.run(0, usage([1, 2], 5000));
    assert.equal(read().cacheActivity.atMs, 1120000);
    assert.equal(cacheExpiryDisplay(read(), 1121000).text, '上次命中 · 闲置 0:01');

    step.run(3, 23, 1, meta(1130, 1135));
    assert.equal(read().cacheActivity.status, 'hit');
    db.prepare('UPDATE steps SET status=5 WHERE idx=3').run();
    const compacted = read();
    assert.equal(compacted.cacheActivity.status, 'compacted');
    assert.equal(compacted.cacheActivity.compactedAfterHit, true);
    assert.equal(cacheExpiryDisplay(compacted, 1136000).text, '压缩后待验证');
    assert.equal(cacheExpiryDisplay(compacted, 1136000).ticking, false);

    step.run(4, 15, 3, meta(1140));
    gen.run(1, usage([4], 0));
    const miss = read();
    assert.equal(miss.cacheActivity.status, 'miss');
    assert.equal(miss.cacheActivity.lastHitAtMs, 1120000);
    assert.equal(miss.cacheActivity.atMs, 1240000);
    assert.equal(cacheExpiryDisplay(miss, 1241000).text, '上次未命中 · 闲置 0:01');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('cache time uses recorded reads and explicit reference windows', () => {
  const atMs = 100000;
  const model = { model: 'Gemini 4 Hydrogen (XHigh)', modelId: 'gemini-4-hydrogen-tiered-xhigh' };
  const payload = { session: model, cacheActivity: { ...model, status: 'hit', atMs, cachedTokens: 4096 } };
  assert.equal(cacheExpiryDisplay(payload, atMs + 1000).text, '上次命中 · 闲置 0:01');
  assert.equal(cacheExpiryDisplay(payload, atMs + 300000).windowEnded, false);
  assert.equal(cacheExpiryDisplay(payload, atMs + 300000).level, 'warm');
  assert.equal(cacheExpiryDisplay(payload, atMs + 301000).level, 'cooling');
  assert.equal(cacheExpiryDisplay(payload, atMs + 601000).level, 'cold');
  assert.equal(cacheExpiryDisplay({ ...payload, prefs: { cacheExpiryMode: 'off' } }, atMs), null);
  assert.equal(cacheExpiryDisplay({ ...payload, session: { modelId: 'claude-sonnet-4-6' } }, atMs).text, '暂无缓存用量记录');
  assert.equal(cacheExpiryDisplay({
    ...payload, cacheActivity: { ...model, atMs: null, cachedTokens: 4096 },
  }, atMs).text, '命中时间未知');
  for (const label of ['Gemini 4 Hydrogen', 'Claude Sonnet 4.6', 'GPT-5.6']) {
    const session = { model: label };
    const prefs = { language: 'en' };
    const miss = cacheExpiryDisplay({
      session, prefs, cacheActivity: { ...session, status: 'miss', atMs, uncachedTokens: 10000, cachedTokens: 0 },
    }, atMs);
    assert.equal(miss.text, 'No recorded cache hit · Idle 0:00');
    assert.equal(miss.level, 'miss');
    const hit = cacheExpiryDisplay({
      session, prefs, cacheActivity: { ...session, atMs, cachedTokens: 5000 },
    }, atMs + 1861000);
    assert.equal(hit.text, 'Cache hit · Idle 31:01');
    assert.equal(hit.level, label.startsWith('Gemini') ? 'cold' : 'cooling');
  }
  const manual = { ...payload, prefs: { cacheTtlPreset: '10m' } };
  assert.equal(cacheExpiryDisplay(manual, atMs + 1000).text, '缓存参考剩余 9:59');
  const pastWindow = cacheExpiryDisplay(manual, atMs + 600000);
  assert.equal(pastWindow.text, '缓存参考窗口已结束');
  assert.equal(pastWindow.windowEnded, true);
  assert.equal(pastWindow.ticking, false);
  assert.equal(cacheExpiryDisplay({
    ...payload, prefs: { cacheTtlPreset: '10m', cacheExpiryMode: 'elapsed' },
  }, atMs + 123000).text, '上次命中 · 闲置 2:03');
  const scriptReading = vm.runInNewContext(getMonitorDisplayScript() + '\ncacheExpiryDisplay(payload, now)', { payload, now: atMs + 301000 });
  assert.equal(scriptReading.level, 'cooling');
  assert.match(scriptReading.title, /Gemini 隐式缓存/);
});

test('cache heat prefers local bins, preserves manual windows, and works in the injected script', () => {
  const atMs = 1000000;
  const cacheProfile = {
    totalSamples: 19,
    buckets: [[4, 5], [0, 0], [1, 5], [2, 4], [5, 5], [0, 0], [0, 0], [0, 0]],
    safeWindowSec: 60,
  };
  for (const model of ['Gemini 4 Neon', 'Claude Sonnet 4.6', 'GPT-5.6']) {
    const payload = {
      session: { model },
      cacheActivity: { model, atMs, status: 'hit', cachedTokens: 6000 },
      cacheProfile,
    };
    const read = (elapsed, prefs = {}) => cacheExpiryDisplay({ ...payload, prefs }, atMs + elapsed * 1000);
    const sparse = read(120);
    assert.equal(sparse.level, 'cooling');
    assert.match(sparse.title, /当前间隔样本不足/);
    assert.match(sparse.title, /60|1 分钟/);
    assert.equal(read(240).level, 'cold');
    assert.equal(read(480).level, 'cooling');
    const warm = read(900, { cacheExpiryMode: 'elapsed' });
    assert.equal(warm.level, 'warm');
    assert.equal(warm.text, '上次命中 · 闲置 15:00');
    assert.match(warm.title, /本机实测.*3–5m 20% \(1\/5\).*10–20m 100% \(5\/5\)/);
    assert.equal(read(900, { cacheExpiryMode: 'off' }), null);
    for (const [preset, seconds] of [['5m', 300], ['10m', 600], ['30m', 1800], ['1h', 3600]]) {
      assert.equal(read(seconds - 1, { cacheTtlPreset: preset }).text, '缓存参考剩余 0:01');
      assert.equal(read(seconds, { cacheTtlPreset: preset }).windowEnded, true);
      const elapsed = read(seconds, { cacheTtlPreset: preset, cacheExpiryMode: 'elapsed' });
      assert.equal(elapsed.level, 'cold');
      assert.equal(elapsed.windowEnded, false);
      assert.equal(elapsed.ticking, true);
    }
    const rendered = vm.runInNewContext(getMonitorDisplayScript() + '\ncacheExpiryDisplay(payload, now)', {
      payload: { ...payload, prefs: { language: 'en' } }, now: atMs + 900000,
    });
    assert.equal(rendered.level, 'warm');
    assert.match(rendered.title, /Local prefix reuse/);
  }
});

test('quotas match explicit pool members', () => {
  const model = { model: 'Gemini 4 Hydrogen (XHigh)', modelId: 'gemini-4-hydrogen-tiered-xhigh' };
  const gemini = { displayName: 'Gemini Models', description: 'Models within this group: Gemini 4 Hydrogen, Gemini 3.8 Flash' };
  const thirdParty = { displayName: 'Claude and GPT models', models: ['Claude Sonnet 4.6', 'GPT-OSS 120B'] };
  assert.equal(matchQuotaGroup([gemini, thirdParty], model), gemini);
  assert.equal(matchQuotaGroup([gemini, thirdParty], { model: 'Claude Sonnet 4.6 (Thinking)' }), thirdParty);
  assert.equal(matchQuotaGroup([gemini, thirdParty], { model: 'Gemini 4 Argon' }), null);
  const buckets = parseQuotaBuckets([
    { window: 'weekly', remainingFraction: 0.43 },
    { bucketId: '3p-5h', resetTime: '2026-11-29T10:00:00Z' },
  ], false);
  assert.deepEqual(buckets.map(({ label, pct }) => [label, pct]), [['5h', 0], ['周', 43]]);
});

test('Codex quota uses reported windows and projects remaining usage without account data', () => {
  const resetsAt = 1_800_000_000;
  const groups = normalizeCodexRateLimits({
    accountId: 'fixture-account',
    rateLimits: {
      limitId: 'codex',
      primary: { usedPercent: 42, windowDurationMins: 300, resetsAt },
      secondary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt },
    },
    rateLimitsByLimitId: {
      codex: {
        primary: { usedPercent: 35.5, windowDurationMins: 300, resetsAt },
        secondary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt },
      },
      specific: { limitName: 'Extra pool', primary: { usedPercent: 120, windowDurationMins: 120, resetsAt: 0 } },
      unknown: { primary: { usedPercent: -5 }, secondary: { usedPercent: null, resetsAt } },
      empty: { primary: { usedPercent: null, resetsAt } },
    },
  });
  const resetTime = new Date(resetsAt * 1000).toISOString();
  assert.deepEqual(groups, [
    { displayName: 'Codex', buckets: [
      { window: '5h', remainingFraction: 0.645, resetTime },
      { window: 'weekly', remainingFraction: 0, resetTime },
    ] },
    { displayName: 'Extra pool', buckets: [{ window: '2h', remainingFraction: 0, resetTime: null }] },
    { displayName: 'unknown', buckets: [{ window: 'primary', remainingFraction: 1, resetTime: null }] },
  ]);
  assert.deepEqual(normalizeCodexRateLimits({ rateLimits: {
    primary: { usedPercent: 61, windowDurationMins: 1440 },
  } }), [{ displayName: 'Codex', buckets: [{ window: 'daily', remainingFraction: 0.39, resetTime: null }] }]);
  assert.deepEqual(normalizeCodexRateLimits(null), []);
});

test('Codex quota queries the App Server after initializing its stdio transport', async () => {
  const fixture = `
    const { createInterface } = require('node:readline');
    let phase = 0;
    const reply = (id, result) => console.log(JSON.stringify({ id, result }));
    createInterface({ input: process.stdin }).on('line', line => {
      const message = JSON.parse(line);
      if (phase === 0 && message.method === 'initialize' && message.params.clientInfo.name === 'agy_monitor') {
        phase = 1;
        reply(message.id, {});
      } else if (phase === 1 && message.method === 'initialized' && message.id === undefined) {
        phase = 2;
        console.log(JSON.stringify({ method: 'account/rateLimits/updated', params: {} }));
      } else if (phase === 2 && message.method === 'account/rateLimits/read') {
        phase = 3;
        reply(message.id, { rateLimits: { limitId: 'codex' } });
      } else {
        process.exit(1);
      }
    });
  `;
  const result = await requestCodexRateLimits(process.execPath, ['-e', fixture], AbortSignal.timeout(5000));
  assert.deepEqual(result, { rateLimits: { limitId: 'codex' } });
});

test('Codex quota refresh is nonblocking, coalesced and preserves the last known status briefly', async (t) => {
  let now = 0;
  let calls = 0;
  let fail = false;
  const rateLimits = { primary: { usedPercent: 10, windowDurationMins: 300 } };
  const monitor = createCodexQuotaMonitor({ now: () => now, read: async () => {
    calls++;
    if (fail) throw new Error('temporarily unavailable');
    return { rateLimits };
  } });
  t.after(monitor.close);

  const loading = monitor.peek();
  assert.deepEqual(loading, { status: 'loading', groups: [] });
  assert.equal(monitor.peek(), loading);
  assert.equal(calls, 0);
  await new Promise(setImmediate);
  const ready = monitor.peek();
  assert.equal(ready.status, 'ready');
  assert.equal(calls, 1);

  now = 59_999;
  assert.equal(monitor.peek(), ready);
  await new Promise(setImmediate);
  assert.equal(calls, 1);
  now = 60_000;
  assert.equal(monitor.peek(), ready);
  await new Promise(setImmediate);
  assert.equal(calls, 2);
  assert.equal(monitor.peek(), ready);

  now = 120_000;
  fail = true;
  monitor.peek();
  await new Promise(setImmediate);
  const stale = monitor.peek();
  assert.equal(stale.status, 'stale');
  assert.deepEqual(stale.groups, ready.groups);

  now = 360_000;
  assert.deepEqual(monitor.peek(), { status: 'loading', groups: [] });
  await new Promise(setImmediate);
  assert.deepEqual(monitor.peek(), { status: 'unavailable', groups: [] });
});

test('Codex quota sidebar renders quota windows, escaped names and fetch status', () => {
  const html = renderSidebarHtml();
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1].split(/\bfunction refreshOverviewClocks\(\)/)[0];
  const render = vm.runInNewContext(script + '\n(data, language) => renderCodexQuotaCard(data, I18N[language], language === "en")');
  const data = { codexQuota: { status: 'ready', groups: normalizeCodexRateLimits({ rateLimits: {
    limitName: '<pool>',
    primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 1_800_000_000 },
    secondary: { usedPercent: 100, windowDurationMins: 10_080 },
  } }) } };
  const rendered = render(data, 'zh-CN');
  for (const text of ['Codex 额度', '剩余', '5h', '周', '80%', '0%', 'data-quota-reset="1800000000000"', '&lt;pool&gt;']) {
    assert.ok(rendered.includes(text), text);
  }
  assert.match(render(data, 'en'), /Codex Limits.*Wk/);
  assert.equal(render({ ...data, prefs: { showCodexQuotaInSidebar: false } }, 'zh-CN'), '');
  assert.match(render({ codexQuota: { status: 'unavailable', groups: [] } }, 'zh-CN'), /暂时无法读取额度/);
});

test('parseGenRow accumulates failed retries while preserving final active context split', () => {
  const raw = makeGen({
    stepIdxs: [3],
    uncached: 1500,
    cached: 48500,
    out: 400,
    ttftSec: 2,
    streamSec: 2,
    model: 'Gemini 4 Carbon (High)',
    modelId: 'gemini-4-carbon',
    retries: [
      { usage: { uncached: 50000, cached: 0, out: 0 }, error: 'network EOF' },
      { usage: null },
    ],
  });
  const parsed = parseGenRow(0, raw);
  assert.equal(parsed.uncached, 51500);
  assert.equal(parsed.cached, 48500);
  assert.equal(parsed.output, 400);
  assert.equal(parsed.contextTokens, 50000);
  assert.equal(parsed.latestUncached, 1500);
  assert.equal(parsed.latestCached, 48500);

  // Explicit non-empty retry counters on final attempt
  const explicitRaw = makeGen({
    stepIdxs: [4],
    uncached: 1500,
    cached: 48500,
    out: 400,
    ttftSec: 2,
    streamSec: 2,
    model: 'Gemini 4 Carbon (High)',
    modelId: 'gemini-4-carbon',
    retries: [
      { usage: { uncached: 50000, cached: 0, out: 0 }, error: 'rate limit' },
      { usage: { uncached: 2000, cached: 48500, out: 400 } },
    ],
  });
  assert.equal(parseGenRow(1, explicitRaw).uncached, 52000);

  // Every standard context category (System, MCP, Subagents, Skills, Plugins, Rules, Tools, Messages) has a distinct non-gray color
  const catRaw = makeGen({
    stepIdxs: [5], uncached: 5000, cached: 80000, out: 100, ttftSec: 1, streamSec: 1,
    model: 'Gemini 4 Hydrogen', modelId: 'gemini-4-hydrogen',
    breakdown: [
      [1, 'System Prompt', 5100],
      [4, 'Mcp Tools', 372],
      [6, 'Subagents', 2800],
      [5, 'Skills', 2800],
      [9, 'Plugins', 1600],
      [3, 'Rules', 132],
      [2, 'Tools', 8300],
      [7, 'Chat Messages', 72000],
    ],
  });
  const catColors = parseGenRow(2, catRaw).breakdown.items.map(i => i.color);
  assert.equal(new Set(catColors).size, 8);
  assert.equal(catColors.some(c => c === '#6b7280' || c === '#9ca3af'), false);
});

test('createSnapshotCache invalidates cleanly on SQLite WAL writes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-monitor-wal-'));
  try {
    const dbPath = join(dir, 'wal.db');
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE t (v INTEGER); INSERT INTO t VALUES (1);');
    let loads = 0;
    const cache = createSnapshotCache(() => ++loads);
    assert.equal(cache.read(dbPath), 1);
    assert.equal(cache.read(dbPath), 1);
    db.exec('INSERT INTO t VALUES (2);');
    assert.equal(cache.read(dbPath), 2);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('createTelemetryController isolates multi-window and empty home tabs from sidebar', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-monitor-ctrl-'));
  try {
    const convA = '11111111-1111-1111-1111-111111111111';
    const convB = '22222222-2222-2222-2222-222222222222';
    writeFileSync(join(dir, `${convA}.db`), 'a');
    writeFileSync(join(dir, `${convB}.db`), 'b');

    const controller = createTelemetryController({
      convDir: dir,
      readSnapshot: (p) => ({ ...EMPTY_DATA, session: { ...EMPTY_DATA.session, model: p.includes(convA) ? 'ModelA' : 'ModelB' } }),
      resolveLatest: () => convA,
      getQuota: async () => ({ quotaGroups: [], cloudPaygo: false }),
      readSettings: () => ({ language: 'zh-CN' }),
    });

    // Window A focused registers convA
    const resA = await controller(convA, { exact: true, focused: true });
    assert.equal(resA.session.model, 'ModelA');
    assert.equal(resA.conversationId, convA);

    // Window B unfocused does NOT hijack lastDeckConvId, and blank home window does NOT wipe it
    const resB = await controller(convB, { exact: true, focused: false });
    assert.equal(resB.session.model, 'ModelB');
    const resEmpty = await controller('', { exact: true, focused: false });
    assert.equal(resEmpty.session.model, '');

    // Sidebar without explicit ID stays on focused convA; explicit sidebar convB overrides deck
    const sidebarDefault = await controller('', false);
    assert.equal(sidebarDefault.session.model, 'ModelA');
    const sidebarExplicit = await controller(convB, false);
    assert.equal(sidebarExplicit.session.model, 'ModelB');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('telemetry revisions include only the current model cache profile', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-monitor-cache-profile-'));
  try {
    writeFileSync(join(dir, 'focused.db'), '');
    const snapshot = { ...EMPTY_DATA, session: { ...EMPTY_DATA.session, model: 'Gemini 4 Neon (High)', modelId: 'gemini-4-neon-tiered-high' } };
    const quota = { quotaGroups: [], cloudPaygo: false };
    let profiles = null;
    let prefs = {};
    const telemetry = createTelemetryController({
      convDir: dir,
      readSnapshot: () => snapshot,
      getQuota: async () => quota,
      readSettings: () => prefs,
      getCacheSurvival: () => profiles,
    });
    const original = await telemetry('focused');
    assert.equal(original.cacheProfile, null);
    profiles = { 'claude sonnet 4 6': { totalSamples: 18 } };
    assert.equal((await telemetry('focused')).revision, original.revision);
    const profile = { totalSamples: 15, buckets: [[12, 15]], safeWindowSec: 60 };
    profiles['gemini 4 neon'] = profile;
    const loaded = await telemetry('focused');
    assert.deepEqual(loaded.cacheProfile, profile);
    assert.equal(Object.hasOwn(loaded, 'cacheSurvivalByModel'), false);
    assert.notEqual(loaded.revision, original.revision);
    profiles = { 'gemini 4 neon': structuredClone(profile), other: { totalSamples: 100 } };
    assert.equal((await telemetry('focused')).revision, loaded.revision);
    prefs = { cacheTtlPreset: '5m' };
    assert.equal((await telemetry('focused')).cacheProfile, null);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('Codex quota only affects enabled sidebar telemetry and its revision', async () => {
  const agyQuota = { quotaGroups: [], cloudPaygo: false };
  let prefs = {};
  let sidebarReads = 0;
  let codexQuota = { status: 'loading', groups: [] };
  const telemetry = createTelemetryController({
    resolveLatest: () => '',
    readSettings: () => prefs,
    getQuota: async () => agyQuota,
    getCodexQuota: () => { sidebarReads++; return codexQuota; },
  });
  const footer = await telemetry('', true);
  assert.equal(footer.codexQuota, null);
  assert.equal(sidebarReads, 0);

  const loading = await telemetry('');
  assert.equal(loading.codexQuota, codexQuota);
  assert.equal((await telemetry('')).revision, loading.revision);
  codexQuota = { status: 'ready', groups: [] };
  const ready = await telemetry('');
  assert.equal(ready.codexQuota, codexQuota);
  assert.notEqual(ready.revision, loading.revision);
  assert.equal((await telemetry('', true)).revision, footer.revision);

  prefs = { showCodexQuotaInSidebar: false };
  assert.equal((await telemetry('')).codexQuota, null);
  assert.equal(sidebarReads, 3);
});

test('host quota is only queried when enabled for the requesting surface', async () => {
  const activeQuota = {
    quotaGroups: [{ displayName: 'Gemini', buckets: [{ window: '5h', remainingFraction: 0.8 }] }],
    cloudPaygo: false,
    quotaStatus: 'ready',
  };
  const codexQuota = { status: 'ready', groups: [] };
  let prefs = { showQuotaInSidebar: false, showQuotaInFooter: false };
  let quotaReads = 0;
  const telemetry = createTelemetryController({
    resolveLatest: () => '',
    readSettings: () => prefs,
    getQuota: async () => { quotaReads++; return activeQuota; },
    getCodexQuota: () => codexQuota,
  });

  const sidebarOff = await telemetry('');
  assert.deepEqual(sidebarOff.quotaGroups, []);
  assert.equal(sidebarOff.cloudPaygo, false);
  assert.equal(sidebarOff.quotaStatus, 'unavailable');
  assert.equal(sidebarOff.codexQuota, codexQuota);
  assert.equal((await telemetry('')).revision, sidebarOff.revision);
  assert.deepEqual((await telemetry('', true)).quotaGroups, []);

  prefs = { showQuotaInSidebar: false, showQuotaInFooter: true, enableFooterBar: false };
  assert.deepEqual((await telemetry('', { exact: true, focused: true })).quotaGroups, []);
  assert.equal(quotaReads, 0);

  prefs = { ...prefs, enableFooterBar: true };
  const sidebar = await telemetry('');
  assert.deepEqual(sidebar.quotaGroups, []);
  assert.notEqual(sidebar.revision, sidebarOff.revision);
  assert.equal(quotaReads, 0);
  const footer = await telemetry('', true);
  assert.equal(footer.quotaGroups, activeQuota.quotaGroups);
  assert.equal(footer.codexQuota, null);
  assert.equal((await telemetry('')).revision, sidebar.revision);
  assert.equal(quotaReads, 1);

  prefs = { showQuotaInSidebar: true, showQuotaInFooter: false };
  assert.deepEqual((await telemetry('', true)).quotaGroups, []);
  const sidebarOn = await telemetry('explicit-target');
  assert.equal(sidebarOn.quotaGroups, activeQuota.quotaGroups);
  assert.notEqual(sidebarOn.revision, sidebar.revision);
  assert.equal(quotaReads, 2);
});

test('a slow quota read cannot change the revision after quota is disabled', async () => {
  const pending = Promise.withResolvers();
  let prefs = {};
  const telemetry = createTelemetryController({
    resolveLatest: () => '',
    readSettings: () => prefs,
    getQuota: () => pending.promise,
  });
  const footer = telemetry('', { exact: true });
  prefs = { showQuotaInSidebar: false };
  const disabled = await telemetry('');
  pending.resolve({ quotaGroups: [], cloudPaygo: true, quotaStatus: 'ready' });
  assert.equal((await footer).cloudPaygo, true);
  const next = await telemetry('');
  assert.equal(next.cloudPaygo, false);
  assert.equal(next.revision, disabled.revision);
});

test('quota requests require a local language service with an explicit port and reject redirects', async (t) => {
  const originalEnv = process.env;
  process.env = { ...originalEnv, ANTIGRAVITY_CSRF_TOKEN: 'fixture-csrf' };
  t.after(() => { process.env = originalEnv; });

  const fetch = t.mock.method(globalThis, 'fetch', async url => Response.json(
    url.pathname.endsWith('/GetUserStatus')
      ? { userStatus: { userTier: { id: 'agy-business-paygo-tier' } } }
      : { groups: [] },
  ));
  const controller = createTelemetryController({ resolveLatest: () => '', readSettings: () => ({}) });

  for (const invalidAddr of [
    'language-service.example.invalid:43129',
    '127.0.0.1',
    'localhost',
    '127.0.0.1:0',
    '127.0.0.1:80',
    'user:pass@127.0.0.1:43129',
    '127.0.0.1:43129/extra',
    '127.0.0.1:43129?x=1',
  ]) {
    process.env.ANTIGRAVITY_LS_ADDRESS = invalidAddr;
    assert.deepEqual((await controller('')).quotaGroups, []);
  }
  assert.equal(fetch.mock.callCount(), 0);

  process.env.ANTIGRAVITY_LS_ADDRESS = '127.0.0.1:43129';
  assert.equal((await controller('')).cloudPaygo, true);
  const requests = fetch.mock.calls.map(({ arguments: [url, options] }) => ({
    url: url.href,
    redirect: options.redirect,
    token: options.headers['x-codeium-csrf-token'],
  }));
  assert.deepEqual(requests, ['RetrieveUserQuotaSummary', 'GetUserStatus'].map(method => ({
    url: 'http://127.0.0.1:43129/exa.language_server_pb.LanguageServerService/' + method,
    redirect: 'error',
    token: 'fixture-csrf',
  })));

  // Separate controller instances maintain isolated quota caches and accept IPv6 loopback
  const ipv6Controller = createTelemetryController({ resolveLatest: () => '', readSettings: () => ({}) });
  process.env.ANTIGRAVITY_LS_ADDRESS = '[::1]:43129';
  assert.equal((await ipv6Controller('')).cloudPaygo, true);
  assert.equal(fetch.mock.calls[2].arguments[0].href, 'http://[::1]:43129/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary');
});

test('ensureLoopbackNoProxy appends local hosts without overwriting user NO_PROXY', () => {
  const emptyEnv = {};
  ensureLoopbackNoProxy(emptyEnv);
  assert.equal(emptyEnv.NO_PROXY, '127.0.0.1,localhost,::1');

  const customEnv = { NO_PROXY: 'corp.internal,127.0.0.1' };
  ensureLoopbackNoProxy(customEnv);
  assert.equal(customEnv.NO_PROXY, 'corp.internal,127.0.0.1,localhost,::1');

  const posixEnv = { no_proxy: 'corp.internal', NO_PROXY: 'corp.internal' };
  ensureLoopbackNoProxy(posixEnv);
  assert.equal(posixEnv.NO_PROXY, 'corp.internal,127.0.0.1,localhost,::1');
  assert.equal(posixEnv.no_proxy, 'corp.internal,127.0.0.1,localhost,::1');

  const wildcardEnv = { NO_PROXY: '*' };
  ensureLoopbackNoProxy(wildcardEnv);
  assert.equal(wildcardEnv.NO_PROXY, '*');
});

test('monitor injector only connects to the discovered local CDP port', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-monitor-cdp-'));
  const portFile = join(dir, 'DevToolsActivePort');
  const localSocket = 'ws://127.0.0.1:43129/devtools/page/local';
  const targets = [
    { id: 'local', webSocketDebuggerUrl: localSocket },
    { id: 'external', webSocketDebuggerUrl: 'ws://debug.example.invalid:43129/devtools/page/external' },
    { id: 'other-port', webSocketDebuggerUrl: 'ws://127.0.0.1:43130/devtools/page/other-port' },
  ].map(target => ({ ...target, type: 'page', url: 'http://127.0.0.1:43800/' }));
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(targets));
  const webSocket = t.mock.method(globalThis, 'WebSocket', function () {
    throw new Error('Stop before opening a socket in this test');
  });
  const injector = startMonitorInjector(async () => null, { portFile, diagFile: join(dir, 'diag.json') });

  try {
    writeFileSync(portFile, '65536');
    await injector.tick();
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal(webSocket.mock.callCount(), 0);

    writeFileSync(portFile, '43129');
    await injector.tick();
    assert.equal(fetch.mock.callCount(), 1);
    const [url, options] = fetch.mock.calls[0].arguments;
    assert.equal(url, 'http://127.0.0.1:43129/json/list');
    assert.equal(options.redirect, 'error');
    assert.deepEqual(webSocket.mock.calls.map(({ arguments: [url] }) => url), [localSocket]);
  } finally {
    await injector.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('matchTurnBarsToCompleted aligns normally at bottom and shifts when scrolled into history', () => {
  const now = 1_700_000_000_000;
  const completed = [
    { turnIndex: 0, endedAtMs: now - 3 * 3_600_000 },
    { turnIndex: 1, endedAtMs: now - 2 * 3_600_000 },
    { turnIndex: 2, endedAtMs: now - 20 * 60_000 },
    { turnIndex: 3, endedAtMs: now - 5 * 60_000 },
  ];

  const atBottom = matchTurnBarsToCompleted(
    [{ barAgeMs: 20 * 60_000 }, { barAgeMs: 5 * 60_000 }],
    completed,
    now,
  );
  assert.deepEqual(atBottom.map(p => p.turn.turnIndex), [3, 2]);

  // Scrolled up so virtualizer only keeps turns 0 and 1 rendered
  const scrolledUp = matchTurnBarsToCompleted(
    [{ barAgeMs: 3 * 3_600_000 }, { barAgeMs: 2 * 3_600_000 }],
    completed,
    now,
  );
  assert.deepEqual(scrolledUp.map(p => p.turn.turnIndex), [1, 0]);
});

test('settings store validates and persists patches', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-monitor-cfg-'));
  try {
    const store = createSettingsStore(join(dir, 'settings.json'));
    assert.equal(store.read().language, 'zh-CN');
    assert.equal(store.read().showCodexQuotaInSidebar, true);
    const updated = store.update({ language: 'en', enableTurnPills: false, showCodexQuotaInSidebar: false, bogus: 123 });
    assert.equal(updated.language, 'en');
    assert.equal(updated.enableTurnPills, false);
    assert.equal(updated.showCodexQuotaInSidebar, false);
    assert.equal('bogus' in updated, false);
    assert.equal(normalizeSettings({ language: 'fr' }).language, 'zh-CN');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('runtime bundle and sidebar HTML compile cleanly and mount outside composer', async () => {
  const bundle = buildRuntimeBundle(123456);
  assert.ok(bundle.code.includes('__agyMonitorDeck'));
  assert.equal(bundle.hash.length, 16);

  // Verify runtime bundle JS compiles cleanly inside VM and injects footer/turn DOM properly
  const makeEl = (tag = 'DIV', className = '', attrs = {}) => {
    const children = [];
    const listeners = {};
    let htmlStr = '';
    const el = {
      tagName: tag.toUpperCase(),
      className,
      style: {},
      scrollTop: 0,
      classList: {
        add(cls) { el.className = Array.from(new Set([...String(el.className || '').split(/\s+/).filter(Boolean), cls])).join(' '); },
        remove(cls) { el.className = String(el.className || '').split(/\s+/).filter(c => c && c !== cls).join(' '); },
      },
      dataset: Object.fromEntries(Object.entries(attrs).filter(([k]) => k.startsWith('data-')).map(([k, v]) => [k.slice(5), v])),
      children,
      parentElement: null,
      shadowRoot: null,
      attributes: { ...attrs },
      get innerHTML() { return htmlStr; },
      set innerHTML(val) {
        htmlStr = String(val || '');
        children.length = 0;
        const tagRe = /<([a-zA-Z0-9-]+)([^>]*)>/g;
        let m;
        while ((m = tagRe.exec(htmlStr))) {
          if (m[1].startsWith('/')) continue;
          const attrStr = m[2];
          const clsMatch = attrStr.match(/class="([^"]*)"/);
          const parsedAttrs = {};
          for (const am of attrStr.matchAll(/([a-zA-Z0-9-]+)="([^"]*)"/g)) {
            parsedAttrs[am[1]] = am[2];
          }
          const node = makeEl(m[1], clsMatch ? clsMatch[1] : '', parsedAttrs);
          node.parentElement = el;
          children.push(node);
        }
      },
      textContent: '',
      hidden: false,
      id: attrs.id || '',
      matches(sel) {
        return sel.split(',').some(s => {
          s = s.trim();
          if (s === 'button' || s === '[role="button"]') return el.tagName === 'BUTTON' || el.attributes.role === 'button';
          return false;
        });
      },
      getAttribute(k) { return el.attributes[k] ?? null; },
      setAttribute(k, v) { el.attributes[k] = String(v); if (k === 'id') el.id = String(v); },
      hasAttribute(k) { return k in el.attributes; },
      removeAttribute(k) { delete el.attributes[k]; },
      appendChild(c) { c.parentElement = el; children.push(c); return c; },
      append(...nodes) { for (const n of nodes) el.appendChild(n); },
      after(n) {
        if (!el.parentElement) return;
        const sibs = el.parentElement.children;
        const idx = sibs.indexOf(el);
        n.parentElement = el.parentElement;
        sibs.splice(idx + 1, 0, n);
      },
      insertBefore(n, ref) {
        const idx = children.indexOf(ref);
        n.parentElement = el;
        children.splice(idx >= 0 ? idx : 0, 0, n);
      },
      remove() {
        if (!el.parentElement) return;
        const sibs = el.parentElement.children;
        const idx = sibs.indexOf(el);
        if (idx >= 0) sibs.splice(idx, 1);
        el.parentElement = null;
      },
      contains(target) {
        let cur = target;
        while (cur) { if (cur === el) return true; cur = cur.parentElement; }
        return false;
      },
      closest(sel) {
        const parts = sel.split(',').map(s => s.trim());
        let cur = el;
        while (cur) {
          for (const p of parts) {
            if (p.startsWith('#') && cur.id === p.slice(1)) return cur;
            if (p.startsWith('.') && String(cur.className).split(/\s+/).includes(p.slice(1).replace(/\\/g, ''))) return cur;
            if (cur.tagName.toLowerCase() === p.toLowerCase()) return cur;
          }
          cur = cur.parentElement;
        }
        return null;
      },
      addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
      dispatchEvent(type, ev = { stopPropagation() {} }) { for (const fn of (listeners[type] || [])) fn(ev); },
      attachShadow() {
        el.shadowRoot = makeEl('SHADOW');
        el.shadowRoot.querySelector = (q) => findAll(el.shadowRoot, q)[0] || null;
        return el.shadowRoot;
      },
      getBoundingClientRect: () => el._rect || { left: 293, top: 200, width: 24, height: 24, right: 317, bottom: 224 },
      querySelector: (q) => findAll(el, q)[0] || null,
      querySelectorAll: (q) => findAll(el, q),
      get nextElementSibling() {
        const s = el.parentElement?.children || [];
        return s[s.indexOf(el) + 1] || null;
      },
    };
    return el;
  };
  const findAll = (root, sel) => {
    const out = [];
    const check = (node) => {
      if (sel === ':scope > [data-agy-turn-host]') {
        return root.children.filter(c => 'data-agy-turn-host' in c.attributes);
      }
      if (sel === ':scope > span:not([data-agy-turn-host])') {
        return root.children.filter(c => c.tagName === 'SPAN' && !('data-agy-turn-host' in c.attributes));
      }
      const walk = (n) => {
        for (const c of n.children) {
          if (sel === '.surface-composer' && String(c.className).includes('surface-composer')) out.push(c);
          else if (sel === '.agy-composer-footer' && String(c.className).includes('agy-composer-footer')) out.push(c);
          else if (sel === '.agy-composer-footer > div:first-child' && n === root && String(c.className).includes('agy-composer-footer')) {}
          else if (sel === 'button, [role="button"]' && (c.tagName === 'BUTTON' || c.attributes.role === 'button')) out.push(c);
          else if (sel === '[data-agy-turn-host]' && 'data-agy-turn-host' in c.attributes) out.push(c);
          else if (sel === '[data-agy-pad]' && 'data-agy-pad' in c.attributes) out.push(c);
          else if (sel.startsWith('[data-k="') && c.attributes['data-k'] === sel.slice(9, -2)) out.push(c);
          else if (sel.startsWith('[data-v="') && c.attributes['data-v'] === sel.slice(9, -2)) out.push(c);
          else if (sel.startsWith('.') && String(c.className).split(/\s+/).includes(sel.slice(1))) out.push(c);
          walk(c);
        }
      };
      walk(node);
      return out;
    };
    if (sel.startsWith(':scope')) return check(root);
    return check(root);
  };

  const body = makeEl('BODY');
  const outer = makeEl('DIV', 'pb-4');
  const wrap = makeEl('DIV', 'flex flex-col w-full shrink-0');
  const surface = makeEl('DIV', 'surface-composer');
  surface._rect = { left: 293, top: 728, width: 768, height: 82, right: 1061, bottom: 810 };
  const cf = makeEl('DIV', 'agy-composer-footer');
  cf._rect = { left: 293, top: 778, width: 768, height: 32, right: 1061, bottom: 810 };
  surface.appendChild(cf);
  wrap.appendChild(surface);

  // Assistant reply action bar (w-full justify-between -> d2 -> d1 -> 好的回答)
  const d3 = makeEl('DIV', 'flex w-full flex-wrap items-center justify-between');
  d3._rect = { left: 293, top: 600, width: 768, height: 24, right: 1061, bottom: 624 };
  const d2 = makeEl('DIV', 'flex min-w-0 items-center justify-end');
  const ageSpan = makeEl('SPAN', 'text-xs');
  ageSpan.textContent = '1分钟前';
  const d1 = makeEl('DIV', 'flex shrink-0 items-center');
  const goodBtn = makeEl('BUTTON', 'agy-button', { 'aria-label': '好的回答' });
  goodBtn._rect = { left: 1009, top: 600, width: 24, height: 24, right: 1033, bottom: 624 };
  d1.appendChild(goodBtn);
  d2.append(ageSpan, d1);
  d3.appendChild(d2);

  // Decoy user input undo button must be ignored
  const userStep = makeEl('DIV', 'group/user-input-step');
  const undoBtn = makeEl('BUTTON', '', { 'aria-label': 'Undo to this point' });
  userStep.appendChild(undoBtn);

  outer.append(userStep, d3, wrap);
  body.appendChild(outer);

  const byId = (id) => findAll(body, '#').concat([]) && (() => {
    let found = null;
    const scan = (n) => { for (const c of n.children) { if (c.id === id) found = c; scan(c); } };
    scan(body);
    return found;
  })();
  let now = Date.now();
  let footerTick = null;
  const ctx = vm.createContext({
    globalThis: null,
    location: { pathname: '/c/11111111-1111-1111-1111-111111111111', href: 'https://127.0.0.1:5000/c/11111111-1111-1111-1111-111111111111' },
    window: { innerWidth: 1440, innerHeight: 851 },
    document: {
      body,
      hasFocus: () => true,
      createElement: (t) => makeEl(t),
      getElementById: byId,
      addEventListener() {},
      removeEventListener() {},
      querySelector: (sel) => {
        if (sel === '.surface-composer, .agy-composer-footer > div:first-child') return findAll(body, '.surface-composer')[0] || null;
        return findAll(body, sel)[0] || null;
      },
      querySelectorAll: (sel) => findAll(body, sel),
    },
    MutationObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: (fn) => 1,
    cancelAnimationFrame() {},
    Date: class extends Date { static now() { return now; } },
    setInterval(fn) { footerTick = fn; return 1; },
    clearInterval() { footerTick = null; },
    setTimeout,
    clearTimeout,
  });
  ctx.globalThis = ctx;

  assert.equal(vm.runInContext(bundle.code, ctx), true);
  const sampleData = {
    session: {
      turnsCount: 1,
      stepsCount: 14,
      mainStepsCount: 4,
      subagentStepsCount: 10,
      compactionsCount: 2,
      subagentCount: 1,
      modelSec: 4,
      toolSec: 2,
      avgTtftSec: 1.2,
      tps: 120,
      modelBreakdown: [
        {
          model: 'Gemini 4 Neon',
          modelId: 'gemini-4-neon',
          reqCount: 1,
          total: 50000,
          tokens: 50000,
          uncached: 10000,
          cached: 39500,
          output: 500,
          cacheHitPct: 79.8,
          modelSec: 1.5,
          avgTtftSec: 1.0,
          tps: 80,
        },
        {
          model: 'Gemini 4 Hydrogen',
          modelId: 'gemini-4-hydrogen',
          reqCount: 3,
          total: 110000,
          tokens: 110000,
          uncached: 1000,
          cached: 108500,
          output: 500,
          cacheHitPct: 99.1,
          modelSec: 2.5,
          avgTtftSec: 1.3,
          tps: 140,
        },
      ],
    },
    tokens: { total: 160000, mainTotal: 150000, subagentTotal: 10000, uncached: 1000, cached: 158000, output: 1000, cacheHitPct: 99.4 },
    context: { usedTokens: 159000, maxTokens: 512000, usedPct: 31, categories: [] },
    subagents: [{ id: 'sub-1', role: 'Code Reviewer', type: 'research', model: 'Orchestrator (Neon)', stepsCount: 10, totalTokens: 10000, isStreaming: false }],
    turns: [{
      turnIndex: 0,
      completed: true,
      hasReply: true,
      total: 160000,
      cacheHitPct: 99.4,
      uncached: 1000,
      cached: 158000,
      output: 1000,
      stepsCount: 14,
      compactionsCount: 1,
      subagentCount: 1,
      subagentTokens: 10000,
      subagentSteps: 10,
      subagents: [{ id: 'sub-1', role: 'Code Reviewer', type: 'research', model: 'Orchestrator (Neon)', stepsCount: 10, totalTokens: 10000 }],
      modelSec: 4,
      toolSec: 2,
      avgTtftSec: 1.2,
      tps: 120,
      endedAtMs: Date.now() - 60_000,
      model: 'Gemini 4 Hydrogen',
      modelBreakdown: [
        {
          model: 'Gemini 4 Neon',
          modelId: 'gemini-4-neon',
          reqCount: 1,
          total: 50000,
          tokens: 50000,
          uncached: 10000,
          cached: 39500,
          output: 500,
          cacheHitPct: 79.8,
          modelSec: 1.5,
          avgTtftSec: 1.0,
          tps: 80,
        },
        {
          model: 'Gemini 4 Hydrogen',
          modelId: 'gemini-4-hydrogen',
          reqCount: 3,
          total: 110000,
          tokens: 110000,
          uncached: 1000,
          cached: 108500,
          output: 500,
          cacheHitPct: 99.1,
          modelSec: 2.5,
          avgTtftSec: 1.3,
          tps: 140,
        },
      ],
    }],
    prefs: { language: 'zh-CN', enableFooterBar: true, enableTurnPills: true },
  };
  assert.equal(ctx.__agyMonitorDeck.apply(sampleData, '/c/11111111-1111-1111-1111-111111111111', 123456), true);

  // Verify standalone footer host mounted AFTER surface-composer (outside it!)
  const footerHost = byId('agy-monitor-footer-host');
  assert.ok(footerHost);
  assert.equal(surface.contains(footerHost), false);
  assert.equal(surface.nextElementSibling, footerHost);
  assert.ok(footerHost.style.cssText.includes('padding:5px 0 0'));
  assert.equal(outer.getAttribute('data-agy-pad'), '1');
  assert.ok(byId('agy-monitor-layout-style')?.textContent?.includes('padding-bottom: 5px !important'));
  assert.equal(footerHost.shadowRoot.querySelector('[data-v="session"]').textContent, '1 轮 14 步 · 120 tok/s');
  assert.equal(footerHost.shadowRoot.querySelector('[data-v="tokens"]').textContent, '160K tok · 缓存命中 99%');
  assert.equal(footerHost.shadowRoot.querySelector('[data-v="context"]').textContent, '31%');
  const ringSpanHtml = footerHost.shadowRoot.querySelector('[data-v="ring"]').innerHTML;
  assert.ok(ringSpanHtml.includes('display:block'), 'Context ring SVG must use display:block to avoid baseline shift');
  assert.ok(footerHost.shadowRoot.children[0].textContent.includes('.agm-pill [data-v="ring"]'), 'Footer style must center ring span wrapper');
  assert.equal(ctx.__agyMonitorDeck.readState(123456).matchedTurnFooters, 1);

  // Hover opens non-pinned preview that hides on mouseleave; click pins card so leaving stays open & subtabs work
  const sessionPillBtn = footerHost.shadowRoot.querySelector('[data-k="session"]');
  sessionPillBtn.dispatchEvent('mouseenter');
  const popCard = byId('agy-monitor-popover-host')?.shadowRoot?.querySelector('.agm-card');
  assert.ok(popCard && !popCard.hidden);
  assert.equal(popCard.className.split(/\s+/).includes('pinned'), false);
  sessionPillBtn.dispatchEvent('mouseleave');
  await new Promise(r => setTimeout(r, 120));
  assert.equal(popCard.hidden, true);

  sessionPillBtn.dispatchEvent('click', { stopPropagation() {} });
  assert.equal(popCard.hidden, false);
  assert.equal(popCard.className.split(/\s+/).includes('pinned'), true);
  sessionPillBtn.dispatchEvent('mouseleave');
  await new Promise(r => setTimeout(r, 120));
  assert.equal(popCard.hidden, false);
  for (const needle of ['上下文压缩', '2 次', '子会话', '1 个 · 10 步', '分模型 (2)']) {
    assert.ok(popCard.innerHTML.includes(needle), `Missing session popover text: ${needle}`);
  }
  popCard.querySelectorAll('.agm-subtab')[1].dispatchEvent('click', { stopPropagation() {} });
  for (const needle of ['Gemini 4 Neon', '79.8%', '1.5 秒', 'Gemini 4 Hydrogen', '99.1%', '140 tok/s']) {
    assert.ok(popCard.innerHTML.includes(needle), `Missing session by-model popover text: ${needle}`);
  }

  // Click token pill (resets sub-tab to summary), then switch to "分模型 (2)" and verify live refresh preserves it
  const tokensPillBtn = footerHost.shadowRoot.querySelector('[data-k="tokens"]');
  tokensPillBtn.dispatchEvent('click', { stopPropagation() {} });
  assert.ok(popCard.innerHTML.includes('含子会话') && popCard.innerHTML.includes('10,000 tok (1 个)'));
  popCard.querySelectorAll('.agm-subtab')[1].dispatchEvent('click', { stopPropagation() {} });
  for (const needle of ['Gemini 4 Neon', '79.8%', '10,000 tok', '39,500 tok', 'Gemini 4 Hydrogen', '99.1%', '108,500 tok']) {
    assert.ok(popCard.innerHTML.includes(needle), `Missing tokens by-model popover text: ${needle}`);
  }
  assert.equal(ctx.__agyMonitorDeck.apply(sampleData, '/c/11111111-1111-1111-1111-111111111111', 123456), true);
  assert.ok(popCard.innerHTML.includes('108,500 tok'), 'Live apply() should preserve pinned tokens models sub-tab');

  // Identical or live-updated apply() preserves popCard.scrollTop cleanly; switching subtabs resets it
  popCard.scrollTop = 42;
  assert.equal(ctx.__agyMonitorDeck.apply(sampleData, '/c/11111111-1111-1111-1111-111111111111', 123456), true);
  assert.equal(popCard.scrollTop, 42);
  const updatedSample = { ...sampleData, tokens: { ...sampleData.tokens, total: 161000 } };
  assert.equal(ctx.__agyMonitorDeck.apply(updatedSample, '/c/11111111-1111-1111-1111-111111111111', 123456), true);
  assert.equal(popCard.scrollTop, 42);
  popCard.querySelectorAll('.agm-subtab')[0].dispatchEvent('click', { stopPropagation() {} });
  assert.equal(popCard.scrollTop, 0);

  // Short viewport clamp ensures top never goes below 8px
  ctx.window.innerHeight = 120;
  popCard._rect = { left: 0, top: 0, width: 280, height: 180, right: 280, bottom: 180 };
  tokensPillBtn.dispatchEvent('click', { stopPropagation() {} }); // closes pinned
  tokensPillBtn.dispatchEvent('click', { stopPropagation() {} }); // re-opens pinned in short viewport
  assert.ok(parseInt(popCard.style.top, 10) >= 8, `Expected clamped top >= 8, got ${popCard.style.top}`);
  ctx.window.innerHeight = 851;
  delete popCard._rect;

  const turnHost = findAll(d3, '[data-agy-turn-host]')[0];
  assert.ok(turnHost);
  assert.equal(turnHost.shadowRoot.querySelector('[data-v="txt"]').textContent, '用量 160K tok');

  // Click per-turn pill, verify summary + switch to per-turn "分模型 (2)" view
  const turnPillBtn = turnHost.shadowRoot.querySelector('.agm-turn-pill');
  turnPillBtn.dispatchEvent('click', { stopPropagation() {} });
  assert.ok(popCard && !popCard.hidden);
  for (const needle of ['2 个模型', 'Gemini 4 Neon', '1 次', 'Gemini 4 Hydrogen', '3 次', '子会话', '1 个 · 10K tok (10 步)', '上下文压缩', '本轮步数', '14 步', '模型用时', '4.0 秒', '工具调用用时', '2.0 秒', '首 token 平均（TTFT）', '1.2 秒', '输出速度（TPS）', '120 tok/s']) {
    assert.ok(popCard.innerHTML.includes(needle), `Missing turn popover text: ${needle}`);
  }
  popCard.querySelectorAll('.agm-subtab')[1].dispatchEvent('click', { stopPropagation() {} });
  for (const needle of ['Gemini 4 Neon', '79.8%', '80 tok/s', 'Gemini 4 Hydrogen', '99.1%', '140 tok/s']) {
    assert.ok(popCard.innerHTML.includes(needle), `Missing turn by-model popover text: ${needle}`);
  }
  assert.ok(footerHost.shadowRoot.querySelector('[data-k="context"]').style.color.includes('hsl(123,'));
  assert.ok(footerHost.shadowRoot.querySelector('[data-v="ring"]').innerHTML.includes('hsl(123,'));

  // High context usage shifts smoothly to yellow-green (hue ~84deg), never amber/red
  const highCtxData = { ...sampleData, context: { usedTokens: 496640, maxTokens: 512000, usedPct: 97, categories: [] } };
  assert.equal(ctx.__agyMonitorDeck.apply(highCtxData, '/c/11111111-1111-1111-1111-111111111111', 123456), true);
  assert.ok(footerHost.shadowRoot.querySelector('[data-k="context"]').style.color.includes('hsl(84,'));
  assert.ok(footerHost.shadowRoot.querySelector('[data-v="ring"]').innerHTML.includes('hsl(84,'));
  assert.equal(footerHost.shadowRoot.querySelector('[data-v="ring"]').innerHTML.includes('#ef4444'), false);

  const model = { model: 'Gemini 4 Hydrogen (High)', modelId: 'gemini-4-hydrogen' };
  const monitoring = {
    ...sampleData,
    session: { ...sampleData.session, ...model },
    cacheActivity: { ...model, atMs: now, cachedTokens: 4096 },
    quotaGroups: [{
      displayName: 'Gemini',
      description: 'Models within this group: Gemini 4 Hydrogen',
      buckets: [
        { window: 'weekly', remainingFraction: 0.95, resetTime: new Date(now + 3600000).toISOString() },
        { window: '5h', remainingFraction: 0.5 },
      ],
    }],
  };
  ctx.__agyMonitorDeck.apply(monitoring, ctx.location.pathname, 123456);
  const clock = footerHost.shadowRoot.querySelector('[data-v="cache-clock"]');
  const quota = footerHost.shadowRoot.querySelector('[data-k="quota"]');
  assert.equal(clock.textContent, '上次命中 · 闲置 0:00');
  assert.equal(clock.dataset.cacheLevel, 'warm');
  assert.equal(quota.hidden, false);
  assert.equal(footerHost.shadowRoot.querySelector('[data-v="quota"]').textContent, '5h 50% · 周 95%');
  ctx.__agyMonitorDeck.apply({
    ...monitoring, quotaStatus: 'stale', quotaLastSuccessAtMs: now - 10_000,
  }, ctx.location.pathname, 123456);
  assert.match(footerHost.shadowRoot.querySelector('[data-v="quota"]').textContent, /^旧数据 · 5h 50%/);
  assert.match(quota.title, /上次更新/);
  quota.dispatchEvent('click', { stopPropagation() {} });
  assert.match(popCard.innerHTML, /配额数据可能已过期/);
  ctx.__agyMonitorDeck.apply({
    ...monitoring, quotaGroups: [], quotaStatus: 'unavailable',
  }, ctx.location.pathname, 123456);
  assert.equal(footerHost.shadowRoot.querySelector('[data-v="quota"]').textContent, '配额 —');
  assert.match(popCard.innerHTML, /暂时无法读取模型配额/);
  assert.doesNotMatch(popCard.innerHTML, /95%/);
  quota.dispatchEvent('click', { stopPropagation() {} });
  now += 1000;
  footerTick();
  assert.equal(clock.textContent, '上次命中 · 闲置 0:01');
  ctx.__agyMonitorDeck.apply({
    ...monitoring, session: { ...sampleData.session, model: 'Gemini 4 Neon', modelId: 'gemini-4-neon' },
  }, ctx.location.pathname, 123456);
  assert.equal(quota.hidden, false);
  assert.equal(footerHost.shadowRoot.querySelector('[data-v="quota"]').textContent, '配额 —');
  assert.equal(clock.textContent, '暂无缓存用量记录');
  ctx.__agyMonitorDeck.apply({
    ...monitoring, prefs: { ...monitoring.prefs, showQuotaInFooter: false, cacheExpiryMode: 'off' },
  }, ctx.location.pathname, 123456);
  assert.equal(quota.hidden, true);
  assert.equal(clock.hidden, true);
  assert.equal(footerTick, null);
  assert.equal(footerHost.shadowRoot.querySelector('[data-v="ring"]').innerHTML.includes('#f59e0b'), false);

  // Verify sidebar HTML + embedded JS script compiles cleanly with zero syntax errors
  const html = renderSidebarHtml();
  assert.ok(html.includes('AGY监控'));
  assert.ok(html.includes('data-tab="usage"'));
  assert.ok(html.includes('/api/usage-stats'));
  assert.ok(html.includes('showCostEstimate'));
  assert.ok(html.includes('u-heat-4'));
  assert.ok(html.includes('Provider / Model'));
  assert.ok(html.includes('分模型'));
  assert.ok(html.includes('lastConvId'));
  assert.ok(html.includes('lastOverviewHtml'));
  assert.ok(html.includes('lastTurnsHtml'));
  assert.ok(html.includes('turnSubTabs'));
  assert.ok(html.includes('上下文压缩'));
  assert.ok(html.includes('子会话明细'));
  assert.ok(html.includes('含子会话'));
  assert.ok(html.includes('本轮步数'));
  assert.ok(html.includes('turn.modelSec'));
  assert.ok(html.includes('turn.toolSec'));
  assert.ok(html.includes('turn.avgTtftSec'));
  assert.ok(html.includes('turn.tps'));
  assert.ok(html.includes('parseQuotaBuckets'));
  assert.ok(html.includes('quotaResetDisplay'));
  assert.ok(html.includes('quota-meter'));
  assert.ok(html.includes('data-cache-clock'));
  assert.ok(html.includes("qs.set('since', lastTelemetryKey)"));
  assert.ok(!html.includes('?force=1'));
  const scriptBody = html.match(/<script>([\s\S]*)<\/script>/)?.[1];
  assert.ok(scriptBody);
  new vm.Script(scriptBody);

  ctx.__agyMonitorDeck.dispose();
  assert.equal(byId('agy-monitor-layout-style'), null);
  assert.equal(outer.hasAttribute('data-agy-pad'), false);
});

test('historical cache sampling buckets idle gaps and warms the selected model data off thread', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-monitor-cache-history-'));
  const nowMs = new Date(2026, 10, 30, 9).getTime();
  const baseSec = nowMs / 1000;
  const cacheFile = join(dir, 'usage.json');
  const workerCacheFile = join(dir, 'worker-usage.json');
  const worker = createAsyncUsageStatsCollector({ convDir: dir, cacheFile: workerCacheFile });
  let fileCount = 0;
  function pair(gap, cached, { previousContext = 6000, currentContext = 7000, otherEffort = false,
    missingTime = false, hasCompaction = false, estimateEnd = false } = {}) {
    const db = new DatabaseSync(join(dir, 'pair-' + fileCount++ + '.db'));
    try {
      db.exec(`
        CREATE TABLE steps(idx INTEGER PRIMARY KEY,step_type INTEGER,status INTEGER,metadata BLOB);
        CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB);
      `);
      const step = db.prepare('INSERT INTO steps VALUES (?,?,?,?)');
      const gen = db.prepare('INSERT INTO gen_metadata VALUES (?,?)');
      const end = baseSec + 100;
      const meta = (start, end) => Buffer.concat([fieldBytes(1, tsPb(start)), ...(end ? [fieldBytes(8, tsPb(end))] : [])]);
      step.run(0, 15, 3, meta(baseSec, estimateEnd ? null : end));
      if (hasCompaction) step.run(1, 23, 5, meta(end + 1, end + 3));
      step.run(2, 15, 3, missingTime ? null : meta(end + gap, end + gap + 10));
      const common = { modelId: 'gemini-4-neon-tiered-high', out: 50, ttftSec: 20, streamSec: 80 };
      gen.run(0, makeGen({ ...common, stepIdxs: [0], model: 'Gemini 4 Neon (High)', uncached: previousContext, cached: 0 }));
      gen.run(1, makeGen({
        ...common, stepIdxs: [2], model: otherEffort ? 'Gemini 4 Neon (XHigh)' : 'Gemini 4 Neon (High)',
        uncached: currentContext - cached, cached,
      }));
    } finally { db.close(); }
  }
  try {
    for (const cached of [4000, 4000, 3000, 4000, 100]) pair(30, cached, { estimateEnd: cached === 3000 });
    for (let i = 0; i < 3; i++) pair(120, 4000);
    for (const cached of [4000, 4000, 4000, 4000, 2999]) pair(240, cached);
    for (const cached of [3500, 6000, 100, 0]) pair(480, cached);
    for (const cached of [0, 100, 200]) pair(1200, cached);
    pair(5000, 4000);
    pair(30, 4000, { hasCompaction: true });
    pair(30, 4000, { previousContext: 3000 });
    pair(30, 4000, { missingTime: true });
    pair(30, 4000, { otherEffort: true });
    pair(30, 100, { currentContext: 2000 });
    pair(-1, 4000);
    pair(86401, 4000);

    const stats = createUsageStatsCollector({ convDir: dir, cacheFile }).readStats({ nowMs });
    const name = 'gemini 4 neon';
    const expected = {
      totalSamples: 21,
      buckets: [[4, 5], [3, 3], [4, 5], [2, 4], [0, 3], [0, 0], [0, 0], [1, 1]],
      safeWindowSec: 300,
    };
    assert.equal(stats.version, 4);
    assert.deepEqual(stats.cacheSurvivalByModel[name], expected);

    const old = JSON.parse(readFileSync(cacheFile, 'utf8'));
    old.version = 3;
    for (const entry of Object.values(old.files)) delete entry.cacheBuckets;
    old.files['deleted.db'] = { ...old.files['pair-0.db'], archived: true };
    writeFileSync(cacheFile, JSON.stringify(old));
    const migrated = createUsageStatsCollector({ convDir: dir, cacheFile }).readStats({ nowMs });
    assert.equal(migrated.days[stats.todayYmd].total, stats.days[stats.todayYmd].total + 13100);
    assert.deepEqual(migrated.cacheSurvivalByModel[name], expected);
    assert.equal(JSON.parse(readFileSync(cacheFile, 'utf8')).version, 4);

    assert.equal(worker.peekCacheSurvival(), null);
    assert.equal(existsSync(workerCacheFile), false);
    let peeked = null;
    for (let i = 0; i < 160 && !peeked; i++) {
      await new Promise(resolve => setTimeout(resolve, 25));
      peeked = worker.peekCacheSurvival();
    }
    assert.deepEqual(peeked?.[name], expected);
  } finally {
    await worker.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('usage worker refreshes after its first snapshot and reuses unchanged history', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-monitor-usage-refresh-'));
  const nowMs = new Date(2026, 10, 29, 9).getTime();
  const db = new DatabaseSync(join(dir, 'worker.db'));
  const collector = createAsyncUsageStatsCollector({ convDir: dir, cacheFile: join(dir, 'usage.json'), staleMs: 0 });
  try {
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE steps(idx INTEGER PRIMARY KEY,metadata BLOB); CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB);');
    db.prepare('INSERT INTO steps VALUES (?,?)').run(0, fieldBytes(1, tsPb(nowMs / 1000)));
    const gen = count => makeGen({ stepIdxs: [0], uncached: count, cached: 0, out: 1, ttftSec: 1, streamSec: 1, model: 'Model', modelId: 'model' });
    db.prepare('INSERT INTO gen_metadata VALUES (?,?)').run(0, gen(100));
    const [initial, concurrent] = await Promise.all([collector.readStats({ nowMs }), collector.readStats({ nowMs })]);
    assert.equal(initial, concurrent);
    assert.equal(initial.days[initial.todayYmd].total, 101);

    db.prepare('UPDATE gen_metadata SET data=? WHERE idx=0').run(gen(250));
    const updated = await collector.readStats({ nowMs: nowMs + 15000 });
    assert.equal(updated.days[updated.todayYmd].total, 251);
    assert.equal(updated.generatedAtMs, nowMs + 15000);
    const same = await collector.readStats({ nowMs: nowMs + 30000 });
    assert.equal(same.generatedAtMs, updated.generatedAtMs);
  } finally {
    await collector.close();
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('createUsageStatsCollector splits days cleanly, avoids subagent double counting, computes cost/colors, and invalidates WAL cache', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-usage-test-'));
  let cDb = null;
  let mDb = null;
  let cDb2 = null;
  let aDb = null;
  try {
    const convDir = join(dir, 'convs');
    mkdirSync(convDir, { recursive: true });
    const cacheFile = join(dir, 'usage-cache.json');
    const stepMeta = (sec) => fieldBytes(1, tsPb(sec));
    const invokePayload = (id) => fieldBytes(140, fieldBytes(2, fieldBytes(3, fieldBytes(9, fieldBytes(5, fieldBytes(1, id))))));
    const nowDt = new Date();
    nowDt.setHours(10, 15, 0, 0);
    const todayMs = nowDt.getTime();
    const todaySec = Math.floor(todayMs / 1000);
    const yestSec = todaySec - 86400;
    const todayYmd = formatLocalYmd(todayMs);
    const yestYmd = formatLocalYmd(yestSec * 1000);

    const makeDb = (path) => {
      const db = new DatabaseSync(path);
      db.exec(`
        PRAGMA journal_mode=WAL;
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
        CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      `);
      return db;
    };

    const childId = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
    const mainPath = join(convDir, 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb.db');
    const childPath = join(convDir, `${childId}.db`);

    cDb = makeDb(childPath);
    cDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(0, 15, 3, stepMeta(todaySec), null);
    cDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(0, makeGen({
      stepIdxs: [0], uncached: 1000, cached: 4000, out: 500, think: 200, ttftSec: 1, streamSec: 2,
      model: 'Gemini 4 Flash', modelId: 'gemini-4-flash',
    }));
    cDb.close();
    cDb = null;

    mDb = makeDb(mainPath);
    // Yesterday step + invoke_subagent step referencing childId + today step at hour 10
    mDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(0, 15, 3, stepMeta(yestSec), null);
    mDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(1, 132, 3, stepMeta(todaySec), invokePayload(childId));
    mDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(2, 15, 3, stepMeta(todaySec), null);
    mDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(0, makeGen({
      stepIdxs: [0], uncached: 2000, cached: 8000, out: 1000, think: 600, ttftSec: 2, streamSec: 2,
      model: 'Claude Opus 4.6', modelId: 'claude-opus-4-6',
    }));
    mDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, makeGen({
      stepIdxs: [2], uncached: 3000, cached: 7000, out: 800, think: 300, ttftSec: 1, streamSec: 3,
      model: 'Claude Opus 4.6', modelId: 'claude-opus-4-6',
    }));
    mDb.close();
    mDb = null;

    const collector = createUsageStatsCollector({ convDir, cacheFile });
    const s1 = collector.readStats({ nowMs: todayMs });
    assert.equal(s1.todayYmd, todayYmd);
    assert.equal(s1.dbCount, 2);
    // Yesterday has only main gen 0 (Claude Opus: 2000+8000+1000 = 11000)
    assert.equal(s1.days[yestYmd].total, 11000);
    assert.equal(s1.days[yestYmd].thinking, 600);
    assert.equal(s1.days[yestYmd].reply, 400);
    // Today has main gen 1 (10800) + child gen 0 (5500) = 16300, counted ONCE (no double counting!)
    assert.equal(s1.days[todayYmd].total, 16300);
    assert.equal(s1.days[todayYmd].thinking, 500);
    assert.equal(s1.days[todayYmd].reply, 800);
    assert.equal(s1.days[todayYmd].reqs, 2);
    assert.equal(s1.todayHours[10].total, 16300);
    assert.equal(s1.todayHours[11].total, 0);

    // Persisted disk cache test with fresh collector instance
    const persisted = JSON.parse(readFileSync(cacheFile, 'utf8'));
    assert.equal(Object.keys(persisted.files).length, 2);

    // Modify child WAL (keep open to keep -wal file non-empty) and verify WAL invalidation
    cDb2 = new DatabaseSync(childPath);
    cDb2.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(1, 15, 3, stepMeta(todaySec + 3600), null);
    cDb2.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, makeGen({
      stepIdxs: [1], uncached: 500, cached: 1500, out: 200, think: 50, ttftSec: 1, streamSec: 1,
      model: 'Gemini 4 Flash', modelId: 'gemini-4-flash',
    }));
    const s2 = createUsageStatsCollector({ convDir, cacheFile }).readStats({ nowMs: todayMs });
    assert.equal(s2.days[todayYmd].total, 18500);
    assert.equal(s2.todayHours[11].total, 2200);
    cDb2.close();
    cDb2 = null;

    // Cost estimation & collision-free model-family colors
    const opusCost = estimateModelCost('Claude Opus 4.6', 1_000_000, 1_000_000, 100_000);
    assert.ok(Math.abs(opusCost.actualUsd - 8.0) < 1e-6); // 5.0 + 0.5 + 2.5
    assert.ok(Math.abs(opusCost.savedUsd - 4.5) < 1e-6); // (1M * (5.0 - 0.5))
    const colors = assignModelColors([
      { name: 'Claude Opus 4.6', total: 500 },
      { name: 'Claude Opus 4.5', total: 300 },
      { name: 'Gemini 4 Hydrogen', total: 400 },
      { name: 'Gemini 3.8 Flash', total: 200 },
      { name: 'GPT-5.3 Codex', total: 250 },
    ]);
    assert.equal(new Set(Object.values(colors)).size, 5);
    assert.equal(colors['Claude Opus 4.6'], '#d97757');
    assert.equal(colors['GPT-5.3 Codex'], '#10b981');

    // Timezone signature change invalidates usage cache and re-buckets cleanly
    const rawCache = JSON.parse(readFileSync(cacheFile, 'utf8'));
    assert.ok(typeof rawCache.tz === 'string' && rawCache.tz.length > 0);
    rawCache.tz = 'off=9999|tz=FakeZone|iana=FakeZone';
    writeFileSync(cacheFile, JSON.stringify(rawCache), 'utf8');
    const sTz = createUsageStatsCollector({ convDir, cacheFile }).readStats({ nowMs: todayMs });
    assert.equal(sTz.days[todayYmd].total, 18500);
    const updatedRawCache = JSON.parse(readFileSync(cacheFile, 'utf8'));
    assert.notEqual(updatedRawCache.tz, 'off=9999|tz=FakeZone|iana=FakeZone');

    // Async worker collector returns identical stats, coalesces calls, and closes cleanly
    const asyncCollector = createAsyncUsageStatsCollector({ convDir, cacheFile });
    try {
      const [a1, a2] = await Promise.all([
        asyncCollector.readStats({ nowMs: todayMs }),
        asyncCollector.readStats({ nowMs: todayMs }),
      ]);
      assert.equal(a1.days[todayYmd].total, 18500);
      assert.equal(a2.days[todayYmd].total, 18500);
    } finally {
      await asyncCollector.close();
    }

    // Pure-streaming TPS + Claude unsplit thinkingTrackedOutput + deleted-DB archive retention
    const archPath = join(convDir, 'cccccccc-3333-4333-8333-cccccccccccc.db');
    aDb = makeDb(archPath);
    aDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(0, 15, 3, stepMeta(todaySec), null);
    aDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(1, 15, 3, stepMeta(todaySec), null);
    aDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(0, makeGen({
      stepIdxs: [0], uncached: 100, cached: 900, out: 120, think: 0, ttftSec: 2, streamSec: 0,
      model: 'Claude Opus 5.5 (High)', modelId: 'claude-opus-5-5',
    }));
    aDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, makeGen({
      stepIdxs: [1], uncached: 100, cached: 900, out: 240, think: 40, ttftSec: 1.5, streamSec: 2.5,
      model: 'Gemini 4 Neon', modelId: 'gemini-4-neon',
    }));
    aDb.close();
    aDb = null;

    const s3 = createUsageStatsCollector({ convDir, cacheFile }).readStats({ nowMs: todayMs });
    const claudeStat = s3.days[todayYmd].byModel['Claude Opus 5.5 (High)'];
    const neonStat = s3.days[todayYmd].byModel['Gemini 4 Neon'];
    // Unsplit Claude (think=0): excluded from thinkingTrackedOutput; streamSec=0 excluded from timedOutput/timedModelSec
    assert.equal(claudeStat.thinkingTrackedOutput, 0);
    assert.equal(claudeStat.timedOutput, 0);
    assert.equal(claudeStat.timedModelSec, 0);
    // Gemini timedModelSec uses pure streaming duration (2.5), excluding TTFT (1.5)
    assert.equal(neonStat.thinkingTrackedOutput, 240);
    assert.equal(neonStat.timedOutput, 240);
    assert.ok(Math.abs(neonStat.timedModelSec - 2.5) < 1e-6);

    // A forced rescan, like normal refresh, must preserve deleted-DB archives.
    rmSync(archPath, { force: true });
    rmSync(`${archPath}-wal`, { force: true });
    rmSync(`${archPath}-shm`, { force: true });
    const sArch = createUsageStatsCollector({ convDir, cacheFile }).readStats({ nowMs: todayMs });
    assert.equal(sArch.days[todayYmd].byModel['Gemini 4 Neon'].total, 1240);
    assert.equal(sArch.days[todayYmd].total, 18500 + 1120 + 1240);

    const sForce = createUsageStatsCollector({ convDir, cacheFile }).readStats({ nowMs: todayMs, forceRefresh: true });
    assert.equal(sForce.days[todayYmd].byModel['Gemini 4 Neon'].total, 1240);
    assert.equal(sForce.days[todayYmd].total, sArch.days[todayYmd].total);
  } finally {
    try { cDb?.close(); } catch {}
    try { mDb?.close(); } catch {}
    try { cDb2?.close(); } catch {}
    try { aDb?.close(); } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('buildConversationTelemetry handles 200-turn 1200-step session accurately in linear time', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-large-conv-'));
  let db = null;
  try {
    const dbPath = join(dir, 'large.db');
    db = new DatabaseSync(dbPath);
    db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      BEGIN;
    `);
    const insStep = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)');
    const insGen = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
    const baseSec = 1_760_000_000;
    let genIdx = 0;
    for (let t = 0; t < 200; t++) {
      const sBase = t * 6;
      insStep.run(sBase, 14, 3, fieldBytes(1, tsPb(baseSec + t * 10)), null);
      insStep.run(sBase + 1, 5, 3, fieldBytes(1, tsPb(baseSec + t * 10 + 1)), null);
      insStep.run(sBase + 2, 5, 3, fieldBytes(1, tsPb(baseSec + t * 10 + 2)), null);
      insStep.run(sBase + 3, 5, 3, fieldBytes(1, tsPb(baseSec + t * 10 + 3)), null);
      insStep.run(sBase + 4, 5, 3, fieldBytes(1, tsPb(baseSec + t * 10 + 4)), null);
      insStep.run(sBase + 5, 15, 3, fieldBytes(1, tsPb(baseSec + t * 10 + 5)), null);
      insGen.run(genIdx++, makeGen({ stepIdxs: [sBase + 5], uncached: 100, cached: 400, out: 50, think: 10, ttftSec: 1, streamSec: 1, model: 'Gemini 4 Flash', modelId: 'gemini-4-flash' }));
    }
    db.exec('COMMIT; PRAGMA wal_checkpoint(TRUNCATE);');
    db.close();
    db = null;

    const snap = buildConversationTelemetry(dbPath);
    assert.equal(snap.session.turnsCount, 200);
    assert.equal(snap.session.stepsCount, 1200);
    assert.equal(snap.turns.length, 200);
    assert.equal(snap.tokens.total, 200 * 550);
    assert.equal(snap.turns[0].total, 550);
    assert.equal(snap.turns[199].total, 550);
    assert.equal(snap.turns[199].completed, true);
  } finally {
    try { db?.close(); } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('startSelfReloadWatcher detects nested asset changes and respects update lock', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-reload-'));
  const sidecarDir = join(root, 'sidecars', 'agy_monitor');
  const nestedDir = join(sidecarDir, 'sidebar');
  mkdirSync(nestedDir, { recursive: true });
  writeFileSync(join(root, 'plugin.json'), '{"version":"1.1.0"}\n');
  const cssFile = join(nestedDir, 'sidebar.css');
  writeFileSync(cssFile, 'body { color: #111; }\n');

  let changed = 0;
  let stop;
  try {
    stop = startSelfReloadWatcher(sidecarDir, () => { changed += 1; }, { pollMs: 20, settleMs: 40 });
    const lockFile = join(root, '.update-in-progress');
    writeFileSync(lockFile, '1');
    writeFileSync(cssFile, 'body { color: #222; background: #fff; }\n');
    await new Promise(r => setTimeout(r, 120));
    assert.equal(changed, 0);

    rmSync(lockFile, { force: true });
    await new Promise(r => setTimeout(r, 160));
    assert.equal(changed, 1);
  } finally {
    stop?.();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
