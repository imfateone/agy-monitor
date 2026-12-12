import { DatabaseSync } from 'node:sqlite';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { parseDurationSec, parsePbMap, parseTimestampMs, readVarint } from './pb.mjs';

const ACTIVE_STATUSES = new Set([1, 2, 8, 9, 11]);
const NON_TOOL_STEPS = new Set([14, 15, 17, 23, 101]);
const SUBAGENT_TOOLS = new Set(['invoke_subagent', 'swarm', 'run_workflow']);
const STEP_META_FIELDS = new Set([1, 4, 7, 8, 26]);
const SAFE_ID_RE = /^[0-9a-zA-Z_-]+$/;
const UUID_GLOBAL_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const UUID_RE = new RegExp(`^${UUID_GLOBAL_RE.source}$`, 'i');

const CATEGORY_STYLES = {
  0: { key: 'unspecified', zh: '其他', en: 'Unspecified', color: '#94a3b8' },
  1: { key: 'system', zh: '系统提示词', en: 'System Prompt', color: '#38bdf8' },
  2: { key: 'tools', zh: '工具定义', en: 'Tools', color: '#a78bfa' },
  3: { key: 'rules', zh: 'Rules', en: 'Rules', color: '#14b8a6' },
  4: { key: 'mcp', zh: 'Mcp Tools', en: 'Mcp Tools', color: '#fb923c' },
  5: { key: 'skills', zh: 'Skills', en: 'Skills', color: '#22c55e' },
  6: { key: 'subagents', zh: 'Subagents', en: 'Subagents', color: '#f472b6' },
  7: { key: 'messages', zh: '对话消息', en: 'Chat Messages', color: '#3b82f6' },
  8: { key: 'memory', zh: '记忆', en: 'Memory', color: '#84cc16' },
  9: { key: 'plugins', zh: 'Plugins', en: 'Plugins', color: '#eab308' },
};

const FALLBACK_CATEGORY_COLORS = ['#06b6d4', '#f472b6', '#22c55e', '#eab308', '#fb923c', '#14b8a6', '#84cc16', '#38bdf8'];

function fileStamp(path) {
  try {
    const s = statSync(path, { bigint: true });
    return { size: s.size, key: `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}` };
  } catch {
    return null;
  }
}

export function stampDb(path) {
  const db = fileStamp(path);
  if (!db || db.size === 0n) return null;
  const wal = fileStamp(`${path}-wal`);
  return `${db.key}|${wal && wal.size > 0n ? wal.key : 'no-wal'}`;
}

export function createSnapshotCache(reader) {
  const cache = new Map();
  const children = new Map();
  const trajectoryIds = new Map();
  function readChild(path, stamp) {
    const hit = children.get(path);
    const value = hit?.stamp === stamp ? hit.value : readDbSnapshot(path);
    children.delete(path);
    children.set(path, { stamp, value });
    if (children.size > 32) children.delete(children.keys().next().value);
    return value;
  }
  function readAliases(path, stamp) {
    const child = children.get(path);
    if (child?.stamp === stamp) return child.value.selfIds;
    const hit = trajectoryIds.get(path);
    const ids = hit?.stamp === stamp ? hit.ids : readTrajectoryAliases(path);
    trajectoryIds.delete(path);
    trajectoryIds.set(path, { stamp, ids });
    if (trajectoryIds.size > 512) trajectoryIds.delete(trajectoryIds.keys().next().value);
    return ids;
  }
  return {
    read(path) {
      const primary = stampDb(path);
      if (!primary) {
        cache.delete(path);
        return null;
      }
      const hit = cache.get(path);
      if (hit?.primary === primary && hit.deps.every(([dep, { readStamp, stamp }]) => readStamp(dep) === stamp)) {
        return hit.value;
      }
      const deps = new Map();
      const trackDep = (depPath, readStamp = stampDb) => {
        if (!depPath || depPath === path) return undefined;
        if (!deps.has(depPath)) deps.set(depPath, { readStamp, stamp: readStamp(depPath) });
        return deps.get(depPath).stamp;
      };
      try {
        const value = reader(path, trackDep, readChild, readAliases);
        cache.delete(path);
        cache.set(path, { primary, deps: [...deps], value });
        if (cache.size > 12) cache.delete(cache.keys().next().value);
        return value;
      } catch {
        return hit?.value ?? null;
      }
    },
  };
}

function readUsageFields(fields, fallback) {
  const value = k => fields.get(k)?.[0] ?? fallback?.get(k)?.[0] ?? 0;
  const think = value(9);
  const reply = value(10);
  // The final attempt may only report input or one output component.
  // A complete split overrides a top-level total, never adds to it.
  const hasSplit = fields.has(9) || fields.has(10);
  const completeSplit = (fields.has(9) || fallback?.has(9)) && (fields.has(10) || fallback?.has(10));
  let output;
  if (fields.has(3)) {
    output = value(3) || ((fields.get(9)?.[0] || 0) + (fields.get(10)?.[0] || 0));
  } else if (hasSplit && completeSplit) {
    output = think + reply;
  } else {
    output = value(3) || think + reply;
  }
  return { uncached: value(2), cached: value(5), output, think: Math.min(think, output) };
}

export function parseGenRow(idx, rawData, { includeContext = true } = {}) {
  const data = rawData instanceof Uint8Array ? rawData : Buffer.from(rawData || []);
  const top = parsePbMap(data);
  if (!top.has(1)) return null;

  const stepIndices = [];
  for (const val of top.get(2) || []) {
    if (typeof val === 'number') {
      stepIndices.push(val);
    } else {
      for (let off = 0; off < val.length;) {
        const [n, nextOff] = readVarint(val, off);
        stepIndices.push(n);
        off = nextOff;
      }
    }
  }

  const m1 = parsePbMap(top.get(1)[0]);
  const usageMap = parsePbMap(m1.get(4)?.[0] || Buffer.alloc(0));
  const mainUsage = readUsageFields(usageMap);
  const ttft = parseDurationSec(m1.get(11)?.[0]);
  const streaming = parseDurationSec(m1.get(12)?.[0]);

  // Sum attempts cleanly if retries recorded token usage separately.
  const retries = m1.get(17) || [];
  let sumUncached = 0;
  let sumCached = 0;
  let sumOutput = 0;
  let sumThink = 0;
  let latest = mainUsage;
  if (retries.length > 0) {
    latest = null;
    for (let i = 0; i < retries.length; i++) {
      const info = parsePbMap(retries[i]);
      const counters = parsePbMap(info.get(2)?.[0] || Buffer.alloc(0));
      const finalSuccess = i === retries.length - 1 && !info.get(3)?.[0]?.length;
      const u = readUsageFields(counters, finalSuccess ? usageMap : undefined);
      if (finalSuccess) latest = u;
      sumUncached += u.uncached;
      sumCached += u.cached;
      sumOutput += u.output;
      sumThink += u.think;
    }
  } else {
    sumUncached = mainUsage.uncached;
    sumCached = mainUsage.cached;
    sumOutput = mainUsage.output;
    sumThink = mainUsage.think;
  }

  let maxContextTokens = 0;
  let breakdown = null;
  if (includeContext && m1.has(9)) {
    const m9 = parsePbMap(m1.get(9)[0]);
    if (m9.has(10)) {
      const m10 = parsePbMap(m9.get(10)[0]);
      if (m10.has(4)) maxContextTokens = m10.get(4)[0] || 0;
      if (m10.has(3)) {
        const m10_3 = parsePbMap(m10.get(3)[0]);
        const items = (m10_3.get(1) || []).map(buf => {
          const s = parsePbMap(buf);
          const id = s.get(2)?.[0] || 0;
          const rawLabel = s.get(1)?.[0]?.toString('utf8') || '';
          const tokens = s.get(4)?.[0] || 0;
          const style = CATEGORY_STYLES[id] || {
            key: `cat_${id}`,
            zh: rawLabel || `分类 ${id}`,
            en: rawLabel || `Category ${id}`,
            color: FALLBACK_CATEGORY_COLORS[Math.abs(id) % FALLBACK_CATEGORY_COLORS.length],
          };
          return { id, key: style.key, zh: style.zh, en: style.en, color: style.color, tokens };
        }).filter(item => item.tokens > 0);
        if (items.length > 0) {
          breakdown = { total: m10_3.get(2)?.[0] || items.reduce((a, b) => a + b.tokens, 0), items };
        }
      }
    }
  }

  let lastStepIndex = -1;
  if (m1.has(20)) {
    for (const kvBuf of m1.get(20)) {
      const kv = parsePbMap(kvBuf);
      const k = kv.get(1)?.[0]?.toString('utf8') || '';
      if (k === 'last_step_index' && kv.has(2)) {
        const n = Number(kv.get(2)[0].toString('utf8'));
        if (Number.isFinite(n)) lastStepIndex = n;
        break;
      }
    }
  }

  const model = m1.get(21)?.[0]?.toString('utf8') || '';
  const modelId = m1.get(19)?.[0]?.toString('utf8') || '';

  return {
    idx,
    stepIndices,
    lastStepIndex,
    contextTokens: latest ? latest.uncached + latest.cached : 0,
    latestUncached: latest?.uncached ?? 0,
    latestCached: latest?.cached ?? 0,
    uncached: sumUncached,
    cached: sumCached,
    output: sumOutput,
    thinking: sumThink,
    latestOutput: latest?.output ?? 0,
    ttft,
    streaming,
    maxContextTokens,
    breakdown,
    model,
    modelId,
  };
}

export function mergeIntervalsSec(intervals) {
  if (!intervals.length) return 0;
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  const merged = [sorted[0].slice()];
  for (let i = 1; i < sorted.length; i++) {
    const [start, end] = sorted[i];
    const prev = merged[merged.length - 1];
    if (start <= prev[1]) prev[1] = Math.max(prev[1], end);
    else merged.push([start, end]);
  }
  return merged.reduce((sum, [a, b]) => sum + (b - a) / 1000, 0);
}

function extractToolName(metaMap) {
  const f4 = metaMap.get(4)?.[0];
  if (!f4) return '';
  return parsePbMap(f4).get(2)?.[0]?.toString('utf8') || '';
}

function parseStep(row) {
  const fields = parsePbMap(row.metadata, STEP_META_FIELDS);
  const createdAtMs = parseTimestampMs(fields.get(1)?.[0]);
  let endedAtMs = parseTimestampMs(fields.get(8)?.[0]) || parseTimestampMs(fields.get(7)?.[0]);
  if (!endedAtMs) {
    for (const transition of parsePbMap(fields.get(26)?.[0]).get(1) || []) {
      const parsed = parsePbMap(transition);
      if (![3, 6, 7, 12].includes(parsed.get(1)?.[0])) continue;
      const time = parseTimestampMs(parsed.get(2)?.[0]);
      if (time && (!endedAtMs || time > endedAtMs)) endedAtMs = time;
    }
  }
  return {
    idx: row.idx,
    stepType: row.step_type,
    status: row.status,
    createdAtMs,
    endedAtMs,
    toolName: row.step_type === 132 ? extractToolName(fields) : '',
  };
}

export function generationDurationSec({ ttft, streaming }) {
  const elapsed = value => Number.isFinite(value) && value > 0 ? value : 0;
  return elapsed(ttft) + elapsed(streaming);
}

export function generationStepTiming(gen, stepsByIndex) {
  let startedAtMs = null;
  let endedAtMs = null;
  let firstStepIndex = Infinity;
  let lastStepIndex = -1;
  for (const idx of gen.stepIndices) {
    const step = stepsByIndex.get(idx);
    if (!step) continue;
    firstStepIndex = Math.min(firstStepIndex, idx);
    lastStepIndex = Math.max(lastStepIndex, idx);
    const start = step.createdAtMs;
    const end = step.endedAtMs;
    if (Number.isFinite(start) && start > 0 && (!startedAtMs || start < startedAtMs)) startedAtMs = start;
    if (Number.isFinite(end) && end > 0 && end >= (start || 0) && (!endedAtMs || end > endedAtMs)) endedAtMs = end;
  }
  if (endedAtMs && startedAtMs && endedAtMs < startedAtMs) endedAtMs = null;
  if (!endedAtMs && startedAtMs) {
    const durationMs = Math.round(1000 * generationDurationSec(gen));
    if (Number.isFinite(durationMs) && durationMs > 0) endedAtMs = startedAtMs + durationMs;
  }
  return { startedAtMs, endedAtMs, firstStepIndex, lastStepIndex };
}

export function isCompletedCompaction(step) {
  return step.stepType === 23 && (step.status === 3 || step.status === 5);
}

function compactionFollowsGeneration(step, gen) {
  if (!step || !gen) return false;
  const lastStep = gen.stepIndices.length ? Math.max(...gen.stepIndices) : gen.lastStepIndex;
  if (lastStep >= 0) return step.idx >= lastStep;
  const compactedAt = step.endedAtMs || step.createdAtMs;
  const generatedAt = gen.endedAtMs || gen.startedAtMs;
  return Boolean(compactedAt && generatedAt && compactedAt >= generatedAt);
}

function describeCacheActivity(gens, latest, compaction) {
  if (!latest) return null;
  const sameModel = g => latest.modelId && g.modelId
    ? g.modelId === latest.modelId
    : Boolean(latest.model && g.model === latest.model);
  const lastHit = gens.findLast(g => g.latestCached > 0 && sameModel(g));
  const lastReported = latest.contextTokens > 0 ? latest : gens.findLast(g => g.contextTokens > 0 && sameModel(g));
  const compacted = compaction && (!lastReported || compactionFollowsGeneration(compaction, lastReported));
  let status = 'unknown';
  if (compacted) status = 'compacted';
  else if (latest.latestCached > 0) status = 'hit';
  else if (latest.latestUncached > 0) status = 'miss';
  return {
    status,
    atMs: latest.endedAtMs || latest.startedAtMs,
    lastHitAtMs: lastHit?.endedAtMs || lastHit?.startedAtMs || null,
    hadHit: Boolean(lastHit),
    model: latest.model,
    modelId: latest.modelId,
    cachedTokens: latest.latestCached,
    uncachedTokens: latest.latestUncached,
    contextTokens: latest.contextTokens,
    compactedAfterHit: compactionFollowsGeneration(compaction, lastHit),
  };
}

function addGenerationToTurn(turn, gen) {
  turn.uncached += gen.uncached;
  turn.cached += gen.cached;
  turn.output += gen.output;
  turn.reqCount++;
  addGenToModelMap(turn._modelMap, gen);
  if (gen.ttft !== null && gen.ttft >= 0) {
    turn._ttftSum += gen.ttft;
    turn._ttftCount++;
  }
  turn.modelSec += generationDurationSec(gen);
  if (gen.streaming > 0 && gen.latestOutput > 0) {
    turn._timedOutput += gen.latestOutput;
    turn._timedModelSec += gen.streaming;
  }
}

function addGenToModelMap(map, g) {
  const label = String(g.model || g.modelId || '').trim();
  const id = String(g.modelId || '').trim();
  if (!label && !id) return;
  const key = label || id;
  let cur = map.get(key);
  if (!cur) {
    cur = {
      model: label || id,
      modelId: id,
      reqCount: 0,
      uncached: 0,
      cached: 0,
      output: 0,
      thinking: 0,
      modelSec: 0,
      _ttftSum: 0,
      _ttftCount: 0,
      _timedOutput: 0,
      _timedModelSec: 0,
    };
    map.set(key, cur);
  } else if (!cur.modelId && id) {
    cur.modelId = id;
  }
  cur.reqCount += 1;
  cur.uncached += g.uncached;
  cur.cached += g.cached;
  cur.output += g.output;
  cur.thinking += g.thinking;
  if (g.ttft !== null && g.ttft >= 0) {
    cur._ttftSum += g.ttft;
    cur._ttftCount += 1;
  }
  cur.modelSec += generationDurationSec(g);
  if (g.streaming !== null && g.streaming > 0 && g.latestOutput > 0) {
    cur._timedOutput += g.latestOutput;
    cur._timedModelSec += g.streaming;
  }
}

function mergeModelMaps(targetMap, srcMap) {
  if (!srcMap) return;
  for (const [key, item] of srcMap.entries()) {
    const cur = targetMap.get(key);
    if (!cur) {
      targetMap.set(key, { ...item });
    } else {
      cur.reqCount += item.reqCount;
      cur.uncached += item.uncached;
      cur.cached += item.cached;
      cur.output += item.output;
      cur.thinking += item.thinking;
      cur.modelSec += item.modelSec;
      cur._ttftSum += item._ttftSum;
      cur._ttftCount += item._ttftCount;
      cur._timedOutput += item._timedOutput;
      cur._timedModelSec += item._timedModelSec;
      if (!cur.modelId && item.modelId) cur.modelId = item.modelId;
    }
  }
}

function finalizeModelBreakdown(map) {
  return [...map.values()].map(item => {
    const total = item.uncached + item.cached + item.output;
    const promptIn = item.uncached + item.cached;
    return {
      model: item.model,
      modelId: item.modelId,
      reqCount: item.reqCount,
      total,
      tokens: total,
      uncached: item.uncached,
      cached: item.cached,
      output: item.output,
      thinking: item.thinking,
      cacheHitPct: promptIn > 0 ? (item.cached / promptIn) * 100 : null,
      modelSec: item.modelSec,
      avgTtftSec: item._ttftCount > 0 ? item._ttftSum / item._ttftCount : null,
      tps: item._timedModelSec > 0 ? item._timedOutput / item._timedModelSec : null,
    };
  });
}

function textField(fields, key) {
  const value = fields?.get(key)?.[0];
  return Buffer.isBuffer(value) ? value.toString('utf8').trim() : '';
}

function readLegacyWorkerIds(value) {
  if (!Buffer.isBuffer(value)) return [];
  const ids = value.toString('utf8').trim().split(/[\s,]+/);
  return ids.every(id => UUID_RE.test(id)) ? ids : [];
}

function extractInvokeSubagentRefs(payloadBuf, selfIds, launchedAtStep, toolName) {
  const blocks = parsePbMap(payloadBuf).get(140) || [];
  const refs = new Map();
  const addRef = (id, role = '', type = '') => {
    if (!SAFE_ID_RE.test(id) || selfIds.has(id)) return;
    const prev = refs.get(id);
    refs.set(id, { id, role: role || prev?.role || '', type: type || prev?.type || '', launchedAtStep, seenAtStep: launchedAtStep });
  };

  for (const block of blocks) {
    if (!Buffer.isBuffer(block)) continue;
    const fields = parsePbMap(block);
    const responses = fields.get(2) || [];
    for (const v2 of responses) {
      for (const v3 of parsePbMap(v2).get(3) || []) {
        const result = parsePbMap(v3);
        for (const v9 of result.get(9) || []) {
          for (const v5 of parsePbMap(v9).get(5) || []) {
            const worker = parsePbMap(v5);
            addRef(textField(worker, 1), textField(worker, 2), textField(worker, 3));
          }
        }
        for (const swarm of result.get(10) || []) {
          for (const record of parsePbMap(swarm).get(4) || []) {
            const worker = parsePbMap(record);
            addRef(textField(worker, 1), textField(worker, 2), 'swarm');
          }
        }
      }
    }
    if (toolName === 'swarm') {
      // Legacy Swarm records may store a bare list alongside the structured result.
      const legacy = [block, ...(fields.get(8) || []), ...responses];
      for (const value of legacy) {
        for (const id of readLegacyWorkerIds(value)) {
          if (!refs.has(id)) addRef(id, '', 'swarm');
        }
      }
      continue;
    }
    if (refs.size && toolName === 'invoke_subagent') continue;
    // Skip structured request arguments when a response is present. The old
    // payload form stores the worker IDs directly in the tool result.
    const resultFields = responses.length
      ? [...fields].filter(([key]) => key !== 1).flatMap(([, values]) => values)
      : [block];
    for (const value of resultFields) {
      if (!Buffer.isBuffer(value)) continue;
      for (const [id] of value.toString('utf8').matchAll(UUID_GLOBAL_RE)) {
        if (selfIds.has(id) || refs.has(id)) continue;
        refs.set(id, { id, role: '', type: '', launchedAtStep, seenAtStep: launchedAtStep });
      }
    }
  }
  return refs.values();
}

function extractCompactionSubagentRefs(payloadBuf, selfIds, seenAtStep) {
  const top = parsePbMap(payloadBuf);
  const f30Buf = top.get(30)?.[0];
  if (!f30Buf) return [];
  const f30 = parsePbMap(f30Buf);
  const refs = [];
  for (const entryBuf of f30.get(20) || []) {
    const entry = parsePbMap(entryBuf);
    const f4 = entry.get(4)?.[0] ? parsePbMap(entry.get(4)[0]) : null;
    const f5 = entry.get(5)?.[0] ? parsePbMap(entry.get(5)[0]) : null;
    const id = textField(f5, 1);
    if (!id || !SAFE_ID_RE.test(id) || selfIds.has(id)) continue;
    const type = textField(f4, 1);
    const role = textField(f4, 2);
    refs.push({ id, role, type, launchedAtStep: -1, seenAtStep });
  }
  return refs;
}

function findLastIndexLE(arr, keyFn, target) {
  let lo = 0;
  let hi = arr.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (keyFn(arr[mid]) <= target) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

function readDbSnapshot(dbPath, { includeTurns = false } = {}) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let genRows = [];
  let parsedSteps = [];
  let execRows = [];
  let trajRows = [];
  let payloadRows = [];
  const subagentToolsByStep = new Map();
  const selfIds = new Set([basename(dbPath, '.db')]);
  try {
    let inTx = false;
    try {
      db.exec('BEGIN DEFERRED');
      inTx = true;
      genRows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
      parsedSteps = db.prepare('SELECT idx, step_type, status, metadata FROM steps ORDER BY idx ASC').all().map(parseStep);
      const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('executor_metadata','trajectory_meta')").all().map(r => r.name));
      if (includeTurns && tables.has('executor_metadata')) {
        execRows = db.prepare('SELECT idx, data FROM executor_metadata ORDER BY idx ASC').all();
      }
      if (tables.has('trajectory_meta')) {
        trajRows = db.prepare('SELECT trajectory_id, cascade_id FROM trajectory_meta').all();
      }
      const targetIdxs = [];
      for (const step of parsedSteps) {
        if (SUBAGENT_TOOLS.has(step.toolName)) {
          targetIdxs.push(step.idx);
          subagentToolsByStep.set(step.idx, step.toolName);
        } else if (isCompletedCompaction(step)) {
          targetIdxs.push(step.idx);
        }
      }
      if (targetIdxs.length && db.prepare('PRAGMA table_info(steps)').all().some(c => c.name === 'step_payload')) {
        for (let i = 0; i < targetIdxs.length; i += 500) {
          const batch = targetIdxs.slice(i, i + 500);
          const placeholders = batch.map(() => '?').join(',');
          payloadRows.push(...db
            .prepare(`SELECT idx, step_type, step_payload FROM steps WHERE idx IN (${placeholders}) ORDER BY idx`)
            .all(...batch));
        }
      }
      db.exec('COMMIT');
      inTx = false;
    } catch (err) {
      if (inTx) {
        try { db.exec('ROLLBACK'); } catch {}
      }
      throw err;
    }
  } finally {
    db.close();
  }

  for (const tm of trajRows) {
    if (tm.trajectory_id) selfIds.add(String(tm.trajectory_id));
    if (tm.cascade_id) selfIds.add(String(tm.cascade_id));
  }
  const refMap = new Map();
  for (const r of payloadRows) {
    if (!r.step_payload) continue;
    const refs = r.step_type === 23
      ? extractCompactionSubagentRefs(r.step_payload, selfIds, r.idx)
      : extractInvokeSubagentRefs(r.step_payload, selfIds, r.idx, subagentToolsByStep.get(r.idx));
    for (const ref of refs) {
      const prev = refMap.get(ref.id);
      if (!prev) {
        refMap.set(ref.id, ref);
      } else {
        if (prev.launchedAtStep < 0 && ref.launchedAtStep >= 0) prev.launchedAtStep = ref.launchedAtStep;
        if (!prev.role && ref.role) prev.role = ref.role;
        if (!prev.type && ref.type) prev.type = ref.type;
      }
    }
  }

  const executors = execRows.map(r => {
    const f = parsePbMap(r.data);
    return {
      reason: f.get(1)?.[0] || 0,
      lastStepIndex: f.size ? (f.get(3)?.[0] ?? 0) : -1,
    };
  });

  const genOptions = { includeContext: includeTurns };
  const parsedGens = genRows.map(r => parseGenRow(r.idx, r.data, genOptions)).filter(Boolean);
  const stepsByIndex = new Map(parsedSteps.map(step => [step.idx, step]));
  const userSteps = parsedSteps.filter(s => s.stepType === 14 && s.status !== 11);
  const checkpointIdxs = parsedSteps.filter(s => s.stepType === 23).map(s => s.idx);
  const completedCompactions = parsedSteps.filter(isCompletedCompaction);
  const compactionsCount = completedCompactions.length;
  const isStreaming = parsedSteps.some(s => s.stepType !== 14 && ACTIVE_STATUSES.has(s.status));

  let uncached = 0;
  let cached = 0;
  let output = 0;
  let thinking = 0;
  let modelSec = 0;
  let timedOutput = 0;
  let timedModelSec = 0;
  let ttftSum = 0;
  let ttftCount = 0;
  let latestMaxContext = 0;
  let latestActiveContext = null;
  let latestBreakdown = null;
  let latestModel = '';
  let latestModelId = '';
  let latestModelGen = null;
  let prevContextTokens = 0;
  let lastCheckpointIdx = -1;
  const modelMap = new Map();

  for (const g of parsedGens) {
    const timing = generationStepTiming(g, stepsByIndex);
    g.startedAtMs = timing.startedAtMs;
    g.endedAtMs = timing.endedAtMs;
    uncached += g.uncached;
    cached += g.cached;
    output += g.output;
    thinking += g.thinking;
    addGenToModelMap(modelMap, g);

    if (g.ttft !== null && g.ttft >= 0) {
      ttftSum += g.ttft;
      ttftCount++;
    }
    modelSec += generationDurationSec(g);
    if (g.streaming !== null && g.streaming > 0 && g.latestOutput > 0) {
      timedOutput += g.latestOutput;
      timedModelSec += g.streaming;
    }
    if (g.maxContextTokens > 0) latestMaxContext = g.maxContextTokens;

    const refIdx = g.stepIndices.length ? Math.max(...g.stepIndices) : g.lastStepIndex;
    const cpIdx = findLastIndexLE(checkpointIdxs, x => x, refIdx);
    const crossedCheckpoint = (cpIdx >= 0 && checkpointIdxs[cpIdx] > lastCheckpointIdx) ? checkpointIdxs[cpIdx] : undefined;
    const contextDropped = g.contextTokens > 0 && prevContextTokens > 0 && g.contextTokens < prevContextTokens * 0.7;
    if (crossedCheckpoint !== undefined || contextDropped) {
      if (crossedCheckpoint !== undefined) lastCheckpointIdx = crossedCheckpoint;
      latestBreakdown = null;
    }

    if (g.contextTokens > 0) {
      latestActiveContext = g;
      prevContextTokens = g.contextTokens;
    }
    if (g.breakdown) latestBreakdown = g.breakdown;
    if (g.model || g.modelId) {
      latestModel = g.model || g.modelId;
      latestModelId = g.modelId;
      latestModelGen = g;
    }
  }

  const latestCacheActivity = includeTurns
    ? describeCacheActivity(parsedGens, latestModelGen, completedCompactions.at(-1))
    : null;

  const toolIntervals = [];
  for (const s of parsedSteps) {
    if (NON_TOOL_STEPS.has(s.stepType)) continue;
    if (s.createdAtMs && s.endedAtMs && s.endedAtMs >= s.createdAtMs) {
      toolIntervals.push([s.createdAtMs, s.endedAtMs]);
    }
  }

  let turns = [];
  if (includeTurns) {
    const completedExecIdxs = executors
      .filter(ex => ex.lastStepIndex >= 0 && ![0, 7, 12].includes(ex.reason))
      .map(ex => ex.lastStepIndex)
      .sort((a, b) => a - b);

    let stepPtr = 0;
    let execPtr = 0;
    turns = userSteps.map((u, i) => {
      const startIdx = u.idx;
      const endIdx = i + 1 < userSteps.length ? userSteps[i + 1].idx - 1 : Infinity;
      while (stepPtr < parsedSteps.length && parsedSteps[stepPtr].idx < startIdx) stepPtr++;
      while (execPtr < completedExecIdxs.length && completedExecIdxs[execPtr] < startIdx) execPtr++;

      let turnStepsCount = 0;
      let hasActive = false;
      let hasPlannerDone = false;
      let hasExecutorDone = false;
      let turnCompactions = 0;
      let maxEndedAtMs = 0;
      const turnToolIntervals = [];

      while (stepPtr < parsedSteps.length && parsedSteps[stepPtr].idx <= endIdx) {
        const s = parsedSteps[stepPtr++];
        turnStepsCount++;
        if (s.stepType !== 14 && ACTIVE_STATUSES.has(s.status)) hasActive = true;
        if (s.stepType === 15 && (s.status === 3 || s.status === 5)) hasPlannerDone = true;
        if (isCompletedCompaction(s)) turnCompactions++;
        if (s.endedAtMs && s.endedAtMs > maxEndedAtMs) maxEndedAtMs = s.endedAtMs;
        if (!NON_TOOL_STEPS.has(s.stepType) && s.createdAtMs && s.endedAtMs && s.endedAtMs >= s.createdAtMs) {
          turnToolIntervals.push([s.createdAtMs, s.endedAtMs]);
        }
      }
      while (execPtr < completedExecIdxs.length && completedExecIdxs[execPtr] <= endIdx) {
        execPtr++;
        hasExecutorDone = true;
      }

      const completed = !hasActive && (hasPlannerDone || hasExecutorDone);

      return {
        turnIndex: i,
        userStepIndex: startIdx,
        _startedAtMs: u.createdAtMs,
        endStepIndex: endIdx,
        completed,
        hasReply: hasPlannerDone,
        uncached: 0,
        cached: 0,
        output: 0,
        total: 0,
        cacheHitPct: null,
        reqCount: 0,
        stepsCount: turnStepsCount,
        compactionsCount: turnCompactions,
        subagentCount: 0,
        subagentTokens: 0,
        subagentSteps: 0,
        subagents: [],
        modelSec: 0,
        toolSec: 0,
        avgTtftSec: null,
        tps: null,
        _toolIntervals: turnToolIntervals,
        _ttftSum: 0,
        _ttftCount: 0,
        _timedOutput: 0,
        _timedModelSec: 0,
        _modelMap: new Map(),
        model: '',
        modelId: '',
        models: [],
        modelBreakdown: [],
        endedAtMs: maxEndedAtMs > 0 ? maxEndedAtMs : null,
      };
    });

    // Preamble calls belong to the first turn. Missing step links inherit
    // the last known anchor, never the newest turn in a later snapshot.
    let anchor = turns[0];
    for (const g of parsedGens) {
      const refIdx = g.stepIndices.length ? Math.max(...g.stepIndices) : g.lastStepIndex;
      if (refIdx >= 0) {
        const tIdx = findLastIndexLE(turns, t => t.userStepIndex, refIdx);
        anchor = turns[Math.max(0, tIdx)];
      }
      const turn = anchor;
      if (!turn) continue;
      addGenerationToTurn(turn, g);
      if (g.model) turn.model = g.model;
      if (g.modelId) turn.modelId = g.modelId;
    }
  }

  return {
    turnsCount: userSteps.length,
    stepsCount: parsedSteps.length,
    compactionsCount,
    isStreaming,
    uncached,
    cached,
    output,
    thinking,
    modelSec,
    timedOutput,
    timedModelSec,
    ttftSum,
    ttftCount,
    toolIntervals,
    latestMaxContext,
    latestActiveContext,
    latestBreakdown,
    latestModel,
    latestModelId,
    latestCacheActivity,
    modelMap,
    turns,
    selfIds,
    stepsByIndex,
    parsedSteps,
    parsedGens,
    subagentRefs: [...refMap.values()],
  };
}

export function isTransientSqliteLockError(err) {
  if (!err) return false;
  if (err.errcode === 5 || err.errcode === 6) return true;
  const hay = [err.code, err.errstr, err.message].filter(Boolean).join(' ').toLowerCase();
  return hay.includes('sqlite_busy')
    || hay.includes('sqlite_locked')
    || hay.includes('database is locked')
    || hay.includes('database is busy');
}

function readTrajectoryAliases(path) {
  let db;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const ids = new Set();
    for (const row of db.prepare('SELECT trajectory_id, cascade_id FROM trajectory_meta').iterate()) {
      for (const id of [row.trajectory_id, row.cascade_id]) {
        if (typeof id === 'string' && SAFE_ID_RE.test(id)) ids.add(id);
      }
    }
    return ids;
  } catch (err) {
    if (isTransientSqliteLockError(err)) throw err;
    return [];
  } finally {
    db?.close();
  }
}

function indexConversationAliases(convDir, trackDep, readAliases) {
  // A missing ID may appear in a new database or be added to an existing one.
  trackDep?.(convDir, path => fileStamp(path)?.key ?? null);
  const index = new Map();
  for (const entry of readdirSync(convDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.db')) continue;
    const path = join(convDir, entry.name);
    const tracked = trackDep?.(path);
    const stamp = tracked === undefined ? stampDb(path) : tracked;
    if (!stamp) continue;
    for (const id of readAliases(path, stamp)) {
      if (!index.has(id)) index.set(id, path);
      else if (index.get(id) !== path) index.set(id, null);
    }
  }
  return index;
}

function collectSubagentGraph(dbPath, main, trackDep, readChild, readAliases) {
  const convDir = dirname(dbPath);
  const root = { snap: main, depth: 0, links: [], anchor: {} };
  const nodes = [root];
  const byPath = new Map([[dbPath, root]]);
  const byIdentity = new Map([...main.selfIds].map(id => [id, root]));
  const byReference = new Map();
  let aliases;

  function resolveReference(ref, depth) {
    let path = join(convDir, `${ref.id}.db`);
    let stamp = trackDep?.(path);
    if (stamp === undefined) stamp = stampDb(path);
    if (stamp === null) {
      aliases ??= indexConversationAliases(convDir, trackDep, readAliases);
      path = aliases.get(ref.id);
      if (!path) return null;
      stamp = trackDep?.(path);
    }
    if (byPath.has(path)) return byPath.get(path);

    let snap;
    try {
      snap = readChild && stamp ? readChild(path, stamp) : readDbSnapshot(path);
    } catch (err) {
      if (isTransientSqliteLockError(err)) throw err;
      return null;
    }
    for (const id of snap.selfIds) {
      const duplicate = byIdentity.get(id);
      if (duplicate) {
        byPath.set(path, duplicate);
        return duplicate;
      }
    }
    const node = { snap, id: basename(path, '.db'), ref, depth, links: [] };
    byPath.set(path, node);
    for (const id of snap.selfIds) byIdentity.set(id, node);
    nodes.push(node);
    return node;
  }

  for (let i = 0; i < nodes.length; i++) {
    const parent = nodes[i];
    for (const ref of parent.snap.subagentRefs) {
      if (!byReference.has(ref.id)) byReference.set(ref.id, resolveReference(ref, parent.depth + 1));
      const target = byReference.get(ref.id);
      if (target && target !== root && target !== parent) parent.links.push({ target, ref });
    }
  }
  return nodes;
}

function getActivityTurn(timeline, atMs, launchTurn, fallbackTurn) {
  if (atMs) {
    const turn = timeline[findLastIndexLE(timeline, t => t._startedAtMs, atMs)];
    if (turn && (!launchTurn || turn.turnIndex >= launchTurn.turnIndex)) return turn;
  }
  return launchTurn || fallbackTurn;
}

function earlierKnownTurn(a, b) {
  return !a || (b && b.turnIndex < a.turnIndex) ? b : a;
}

function resolveSubagentTurnAnchors(root, turns, timeline) {
  const byStep = idx => turns[findLastIndexLE(turns, t => t.userStepIndex, idx)];
  const pending = new Set([root]);
  // A child can be found first through a later direct reference. Propagate the
  // earliest admissible anchors through every path before assigning any usage.
  for (const parent of pending) {
    pending.delete(parent);
    const parentLaunch = parent.anchor.launchTurn;
    const parentFallback = parent.anchor.fallbackTurn;
    for (const { target, ref } of parent.links) {
      const hasLaunch = ref.launchedAtStep >= 0 && ref.seenAtStep >= ref.launchedAtStep;
      let launchTurn;
      let fallbackTurn;
      if (parent === root) {
        launchTurn = hasLaunch ? byStep(ref.launchedAtStep) : undefined;
        fallbackTurn = byStep(ref.seenAtStep);
      } else {
        const launchAt = hasLaunch ? parent.snap.stepsByIndex.get(ref.launchedAtStep)?.createdAtMs : null;
        const seenAt = parent.snap.stepsByIndex.get(ref.seenAtStep)?.createdAtMs;
        launchTurn = launchAt ? getActivityTurn(timeline, launchAt, parentLaunch, parentFallback) : parentLaunch;
        fallbackTurn = getActivityTurn(timeline, seenAt, parentLaunch, parentFallback);
      }

      const previous = target.anchor;
      if (previous) {
        // An undated launch leaves timed activity eligible for earlier rounds.
        // The observed turn remains a fallback for records without timestamps.
        launchTurn = previous.launchTurn && launchTurn ? earlierKnownTurn(previous.launchTurn, launchTurn) : undefined;
        fallbackTurn = earlierKnownTurn(previous.fallbackTurn, fallbackTurn);
        if (launchTurn === previous.launchTurn && fallbackTurn === previous.fallbackTurn) continue;
      }
      target.anchor = { launchTurn, fallbackTurn };
      pending.add(target);
    }
  }
}

function addSubagentToTurns(snap, entry, timeline, launchTurn, fallbackTurn, latestTurn) {
  const detailsByTurn = new Map();
  const detailFor = (turn) => {
    let detail = detailsByTurn.get(turn);
    if (!detail) {
      detail = {
        id: entry.id, role: entry.role, type: entry.type, model: entry.model,
        totalTokens: 0, stepsCount: 0, isStreaming: false,
      };
      detailsByTurn.set(turn, detail);
    }
    return detail;
  };

  for (const step of snap.parsedSteps) {
    const turn = getActivityTurn(timeline, step.createdAtMs, launchTurn, fallbackTurn);
    if (!turn) continue;
    const detail = detailFor(turn);
    detail.stepsCount++;
    if (step.stepType !== 14 && ACTIVE_STATUSES.has(step.status)) detail.isStreaming = true;
    if (!NON_TOOL_STEPS.has(step.stepType) && step.createdAtMs && step.endedAtMs >= step.createdAtMs) {
      turn._toolIntervals.push([step.createdAtMs, step.endedAtMs]);
    }
  }
  for (const gen of snap.parsedGens) {
    const atMs = gen.startedAtMs || snap.stepsByIndex.get(gen.lastStepIndex)?.createdAtMs;
    const turn = getActivityTurn(timeline, atMs, launchTurn, fallbackTurn);
    if (!turn) continue;
    addGenerationToTurn(turn, gen);
    detailFor(turn).totalTokens += gen.uncached + gen.cached + gen.output;
  }
  for (const [turn, detail] of detailsByTurn) {
    turn.subagents.push(detail);
    turn.subagentCount++;
    turn.subagentTokens += detail.totalTokens;
    turn.subagentSteps += detail.stepsCount;
    turn.stepsCount += detail.stepsCount;
    if (detail.isStreaming && turn === latestTurn) turn.completed = false;
  }
}

export function buildConversationTelemetry(dbPath, trackDep, readChild, readAliases = readTrajectoryAliases) {
  const main = readDbSnapshot(dbPath, { includeTurns: true });
  const turns = main.turns;
  const timeline = turns.filter(t => t._startedAtMs).sort((a, b) => a._startedAtMs - b._startedAtMs);
  const latestTurn = turns.at(-1);
  const nodes = collectSubagentGraph(dbPath, main, trackDep, readChild, readAliases);
  resolveSubagentTurnAnchors(nodes[0], turns, timeline);
  const sessionModelMap = main.modelMap;
  const allToolIntervals = main.toolIntervals;
  const mainStepsCount = main.stepsCount;
  let subagentStepsCount = 0;
  let totalUncached = main.uncached;
  let totalCached = main.cached;
  let totalOutput = main.output;
  let totalThinking = main.thinking;
  let modelSec = main.modelSec;
  let timedOutput = main.timedOutput;
  let timedModelSec = main.timedModelSec;
  let ttftSum = main.ttftSum;
  let ttftCount = main.ttftCount;
  let anySubagentStreaming = false;
  const allSubagents = [];

  for (const { id, snap, ref, depth, anchor: { launchTurn, fallbackTurn } } of nodes.slice(1)) {
    subagentStepsCount += snap.stepsCount;
    totalUncached += snap.uncached;
    totalCached += snap.cached;
    totalOutput += snap.output;
    totalThinking += snap.thinking;
    modelSec += snap.modelSec;
    timedOutput += snap.timedOutput;
    timedModelSec += snap.timedModelSec;
    ttftSum += snap.ttftSum;
    ttftCount += snap.ttftCount;
    for (const interval of snap.toolIntervals) allToolIntervals.push(interval);
    if (snap.isStreaming) anySubagentStreaming = true;
    mergeModelMaps(sessionModelMap, snap.modelMap);

    const modelBreakdown = finalizeModelBreakdown(snap.modelMap);
    const entry = {
      id,
      role: ref.role || ref.type || 'subagent',
      type: ref.type || 'subagent',
      depth,
      turnIndex: launchTurn?.turnIndex ?? fallbackTurn?.turnIndex ?? -1,
      model: snap.latestModel || snap.latestModelId,
      modelId: snap.latestModelId,
      models: modelBreakdown.map(m => m.model),
      modelBreakdown,
      stepsCount: snap.stepsCount,
      totalTokens: snap.uncached + snap.cached + snap.output,
      uncached: snap.uncached,
      cached: snap.cached,
      output: snap.output,
      modelSec: snap.modelSec,
      toolSec: mergeIntervalsSec(snap.toolIntervals),
      avgTtftSec: snap.ttftCount > 0 ? snap.ttftSum / snap.ttftCount : null,
      tps: snap.timedModelSec > 0 ? snap.timedOutput / snap.timedModelSec : null,
      isStreaming: snap.isStreaming,
    };
    allSubagents.push(entry);
    addSubagentToTurns(snap, entry, timeline, launchTurn, fallbackTurn, latestTurn);
  }

  for (const t of turns) {
    t.total = t.uncached + t.cached + t.output;
    const promptIn = t.uncached + t.cached;
    t.cacheHitPct = promptIn > 0 ? (t.cached / promptIn) * 100 : null;
    t.toolSec = mergeIntervalsSec(t._toolIntervals);
    t.avgTtftSec = t._ttftCount > 0 ? t._ttftSum / t._ttftCount : null;
    t.tps = t._timedModelSec > 0 ? t._timedOutput / t._timedModelSec : null;
    t.modelBreakdown = finalizeModelBreakdown(t._modelMap);
    t.models = t.modelBreakdown.map(m => m.model);
    if (!t.model) t.model = t.modelBreakdown.at(-1)?.model || main.latestModel || main.latestModelId;
    if (!t.modelId) t.modelId = t.modelBreakdown.at(-1)?.modelId || main.latestModelId;
  }

  const toolSec = mergeIntervalsSec(allToolIntervals);
  const avgTtftSec = ttftCount > 0 ? ttftSum / ttftCount : null;
  const tps = timedModelSec > 0 ? timedOutput / timedModelSec : null;
  const mainTotal = main.uncached + main.cached + main.output;
  const totalTokens = totalUncached + totalCached + totalOutput;
  const subagentTotal = Math.max(0, totalTokens - mainTotal);
  const totalPromptInput = totalUncached + totalCached;
  const cacheHitPct = totalPromptInput > 0 ? (totalCached / totalPromptInput) * 100 : null;
  const sessionModelBreakdown = finalizeModelBreakdown(sessionModelMap);

  // Context breakdown reflects main conversation context window strictly
  const usedTokens = main.latestActiveContext?.contextTokens || main.latestBreakdown?.total || 0;
  const maxTokens = main.latestMaxContext;
  const usedPct = maxTokens > 0 ? Math.round((usedTokens / maxTokens) * 100) : 0;

  let contextCategories = [];
  if (main.latestBreakdown?.items?.length) {
    contextCategories = main.latestBreakdown.items;
  } else if (main.latestActiveContext && usedTokens > 0) {
    if (main.latestActiveContext.latestCached > 0) {
      contextCategories.push({ id: 7, key: 'cached', zh: '缓存读取', en: 'Cached Input', color: CATEGORY_STYLES[7].color, tokens: main.latestActiveContext.latestCached });
    }
    if (main.latestActiveContext.latestUncached > 0) {
      contextCategories.push({ id: 1, key: 'uncached', zh: '未缓存输入', en: 'Uncached Input', color: CATEGORY_STYLES[1].color, tokens: main.latestActiveContext.latestUncached });
    }
  }

  return {
    session: {
      turnsCount: main.turnsCount,
      stepsCount: mainStepsCount + subagentStepsCount,
      mainStepsCount,
      subagentStepsCount,
      compactionsCount: main.compactionsCount,
      subagentCount: allSubagents.length,
      modelSec,
      toolSec,
      avgTtftSec,
      tps,
      model: main.latestModel,
      modelId: main.latestModelId,
      models: sessionModelBreakdown.map(m => m.model),
      modelBreakdown: sessionModelBreakdown,
      isStreaming: main.isStreaming || anySubagentStreaming,
    },
    tokens: {
      total: totalTokens,
      mainTotal,
      subagentTotal,
      uncached: totalUncached,
      cached: totalCached,
      output: totalOutput,
      thinking: totalThinking,
      cacheHitPct,
    },
    context: {
      usedTokens,
      maxTokens,
      usedPct,
      categories: contextCategories,
      breakdownTotal: main.latestBreakdown?.total || usedTokens,
    },
    cacheActivity: main.latestCacheActivity,
    subagents: allSubagents,
    turns: turns.map(({ endStepIndex, _startedAtMs, _toolIntervals, _ttftSum, _ttftCount, _timedOutput, _timedModelSec, _modelMap, ...rest }) => rest),
  };
}

export function resolveLatestConversationId(convDir = join(homedir(), '.gemini', 'antigravity', 'conversations')) {
  if (!existsSync(convDir)) return '';
  const files = readdirSync(convDir)
    .filter(f => f.endsWith('.db'))
    .map(f => ({ id: basename(f, '.db'), mtimeMs: statSync(join(convDir, f)).mtimeMs }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files[0]?.id || '';
}
