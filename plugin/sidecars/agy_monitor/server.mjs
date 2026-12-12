import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCodexQuotaMonitor } from './codex_quota.mjs';
import { ensureLoopbackNoProxy, installEpipeGuard } from './host_bridge.mjs';
import { startMonitorInjector } from './injector.mjs';
import { modelKey } from './monitor_display.mjs';
import { startSelfReloadWatcher } from './reload.mjs';
import { createSettingsStore } from './settings.mjs';
import { buildConversationTelemetry, createSnapshotCache, resolveLatestConversationId } from './telemetry.mjs';
import { renderSidebarHtml } from './ui.mjs';
import { createAsyncUsageStatsCollector } from './usage_stats.mjs';

const CONV_DIR = join(homedir(), '.gemini', 'antigravity', 'conversations');
const settingsStore = createSettingsStore();
const snapshotCache = createSnapshotCache(buildConversationTelemetry);
const usageStatsCollector = createAsyncUsageStatsCollector({ convDir: CONV_DIR });

const QUOTA_REFRESH_MS = 10_000;
const QUOTA_MAX_AGE_MS = 60_000;
const NO_QUOTA = Object.freeze({ quotaGroups: [], cloudPaygo: false, quotaStatus: 'unavailable' });

function quotaGroup(group) {
  if (!group || !Array.isArray(group.buckets) || !group.buckets.length) {
    throw new Error('Missing quota buckets');
  }
  for (const bucket of group.buckets) {
    const raw = bucket?.remainingFraction;
    // Proto JSON may omit zero; only a real reset timestamp confirms that case.
    if (raw == null && typeof bucket?.resetTime === 'string' && Number.isFinite(Date.parse(bucket.resetTime))) continue;
    const fraction = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
    if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) throw new Error('Invalid quota fraction');
  }
  return {
    displayName: group.displayName || group.label || '',
    description: group.description || '',
    buckets: group.buckets,
    models: [...new Set([group.models, group.modelIds].filter(Array.isArray).flat()
      .flatMap(model => typeof model === 'string' ? [model] : [model?.modelId, model?.id, model?.displayName, model?.label])
      .filter(model => typeof model === 'string' && model.trim()))],
  };
}

export function createQuotaFetcher({ now = Date.now } = {}) {
  let session = null;

  return async function fetchQuota() {
    const rawAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
    const lsUrl = rawAddr ? URL.parse(`http://${rawAddr}`) : null;
    const lsPort = Number(lsUrl?.port);
    const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    if (
      !csrf || !lsUrl || !['127.0.0.1', '[::1]', 'localhost'].includes(lsUrl.hostname)
      || !lsUrl.port || !Number.isInteger(lsPort) || lsPort < 1 || lsPort > 65535
      || lsUrl.username || lsUrl.password || lsUrl.pathname !== '/' || lsUrl.search || lsUrl.hash
    ) {
      session = null;
      return NO_QUOTA;
    }

    // Cache only within a single host session. A pending response from the
    // previous connection must never repopulate a newer session's quota.
    if (!session || session.address !== rawAddr || session.csrf !== csrf) {
      session = { address: rawAddr, csrf, snapshot: NO_QUOTA, key: '', validAt: -Infinity, attemptedAt: -Infinity, pending: null };
    }
    const state = session;
    const current = now();
    const age = current - state.validAt;
    if (age < 0 || age >= QUOTA_MAX_AGE_MS) state.snapshot = NO_QUOTA;
    if (state.pending) return state.snapshot !== NO_QUOTA ? state.snapshot : state.pending;
    if (current >= state.attemptedAt && current - state.attemptedAt < QUOTA_REFRESH_MS) return state.snapshot;
    const previous = state.snapshot;

    state.pending = (async () => {
      const call = method => fetch(new URL(`/exa.language_server_pb.LanguageServerService/${method}`, lsUrl), {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', 'x-codeium-csrf-token': csrf },
        body: '{}',
        signal: AbortSignal.timeout(3000),
      });
      try {
        const res = await call('RetrieveUserQuotaSummary');
        if (!res.ok) throw new Error('Quota request failed');
        const data = await res.json();
        const groups = data?.response?.groups ?? data?.groups;
        if (groups != null && !Array.isArray(groups)) throw new Error('Unexpected quota response');
        const quotaGroups = (groups ?? []).map(quotaGroup);
        let cloudPaygo = false;
        if (!quotaGroups.length) {
          // Only a confirmed pay-as-you-go account intentionally has no pools.
          const st = await call('GetUserStatus');
          if (st.ok) cloudPaygo = (await st.json())?.userStatus?.userTier?.id === 'agy-business-paygo-tier';
          if (!cloudPaygo) throw new Error('Missing quota data');
        }
        const next = { quotaGroups, cloudPaygo, quotaStatus: 'ready' };
        const key = JSON.stringify(next);
        if (state.snapshot.quotaStatus !== 'ready' || state.key !== key) {
          state.snapshot = next;
          state.key = key;
        }
        state.validAt = now();
      } catch {
        const elapsed = now() - state.validAt;
        if (elapsed < 0 || elapsed >= QUOTA_MAX_AGE_MS || !state.snapshot.quotaGroups.length) {
          state.snapshot = NO_QUOTA;
        } else if (state.snapshot.quotaStatus !== 'stale') {
          state.snapshot = { ...state.snapshot, quotaStatus: 'stale', quotaLastSuccessAtMs: state.validAt };
        }
      }
      return session === state ? state.snapshot : NO_QUOTA;
    })().finally(() => {
      state.attemptedAt = now();
      state.pending = null;
    });
    // Fresh data remains visible during background refresh; cold reads wait.
    return previous !== NO_QUOTA ? previous : state.pending;
  };
}

export const EMPTY_DATA = Object.freeze({
  session: {
    turnsCount: 0,
    stepsCount: 0,
    mainStepsCount: 0,
    subagentStepsCount: 0,
    compactionsCount: 0,
    subagentCount: 0,
    modelSec: 0,
    toolSec: 0,
    avgTtftSec: null,
    tps: null,
    model: '',
    modelId: '',
    models: [],
    modelBreakdown: [],
    isStreaming: false,
  },
  tokens: { total: 0, mainTotal: 0, subagentTotal: 0, uncached: 0, cached: 0, output: 0, thinking: 0, cacheHitPct: null },
  context: { usedTokens: 0, maxTokens: 0, usedPct: 0, categories: [], breakdownTotal: 0 },
  cacheActivity: null,
  cacheProfile: null,
  subagents: [],
  turns: [],
});

/**
 * Resolves telemetry per target while keeping sidebar queries isolated from
 * unfocused or empty browser pages in multi-window sessions.
 */
export function createTelemetryController({
  convDir = CONV_DIR,
  readSnapshot = (p) => snapshotCache.read(p),
  resolveLatest = (d) => resolveLatestConversationId(d),
  getQuota = createQuotaFetcher(),
  getCodexQuota = () => null,
  readSettings = () => settingsStore.read(),
  getCacheSurvival = () => null,
} = {}) {
  let lastDeckConvId = '';
  const versions = new WeakMap();
  const boot = Date.now().toString(36) + '-' + process.pid;
  let nextVersion = 0;
  let prefsKey = '';
  let prefsVersion = 0;
  function versionOf(value) {
    if (!value || typeof value !== 'object') return 0;
    if (!versions.has(value)) versions.set(value, ++nextVersion);
    return versions.get(value);
  }

  return async function getTelemetry(convId, opts = false) {
    const exact = typeof opts === 'boolean' ? opts : Boolean(opts?.exact);
    const focused = typeof opts === 'object' && opts !== null ? Boolean(opts.focused) : false;
    const safeId = typeof convId === 'string' && /^[0-9a-zA-Z_-]+$/.test(convId) ? convId : '';

    let targetId = '';
    if (exact) {
      if (safeId && (focused || !lastDeckConvId)) lastDeckConvId = safeId;
      targetId = safeId;
    } else if (convId) {
      // An explicit sidebar target is authoritative even before its DB exists.
      // It still receives sidebar-only data such as Codex quota.
      targetId = safeId;
    } else if (lastDeckConvId && existsSync(join(convDir, `${lastDeckConvId}.db`))) {
      targetId = lastDeckConvId;
    } else {
      targetId = resolveLatest(convDir);
    }

    const dbPath = targetId ? join(convDir, `${targetId}.db`) : '';
    const data = dbPath && existsSync(dbPath) ? (readSnapshot(dbPath) || EMPTY_DATA) : EMPTY_DATA;
    const prefs = readSettings();
    const cacheModel = modelKey(data.session?.modelId) || modelKey(data.session?.model);
    const cacheAuto = (prefs.cacheTtlPreset ?? 'auto') === 'auto' && prefs.cacheExpiryMode !== 'off';
    const profiles = cacheModel && cacheAuto ? getCacheSurvival() : null;
    const cacheProfile = profiles && Object.hasOwn(profiles, cacheModel) ? profiles[cacheModel] : null;
    const codexQuota = !exact && prefs.showCodexQuotaInSidebar !== false ? getCodexQuota() : null;
    const nextPrefsKey = JSON.stringify(prefs);
    if (nextPrefsKey !== prefsKey) {
      prefsKey = nextPrefsKey;
      prefsVersion++;
    }
    // Capture the settings revision before a slow quota read can be overtaken.
    const requestPrefsVersion = prefsVersion;
    const needQuota = exact
      ? prefs.enableFooterBar !== false && prefs.showQuotaInFooter !== false
      : prefs.showQuotaInSidebar !== false;
    const quota = needQuota ? await getQuota() : NO_QUOTA;
    return {
      conversationId: targetId,
      revision: [boot, versionOf(data), versionOf(quota), versionOf(codexQuota), requestPrefsVersion, JSON.stringify(cacheProfile)].join(':'),
      ...data,
      ...quota,
      codexQuota,
      cacheProfile,
      prefs,
    };
  };
}

const codexQuotaMonitor = createCodexQuotaMonitor();
const getTelemetry = createTelemetryController({
  getCodexQuota: codexQuotaMonitor.peek,
  getCacheSurvival: () => usageStatsCollector.peekCacheSurvival(),
});

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  ensureLoopbackNoProxy();
  installEpipeGuard();
}

let injector = null;
if (isMain && process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) {
  const { SidecarApp } = await import('sidecar_sdk');
  const app = new SidecarApp();
  const sidebarHtml = renderSidebarHtml();
  app.page('/', () => sidebarHtml);
  app.api('/api/telemetry', async (data) => {
    const telemetry = await getTelemetry(data?.conversationId || app.config.conversationId, false);
    const cdp = injector?.status?.() || { cdpState: 'unknown', matchedTurnFooters: 0 };
    const revision = [telemetry.conversationId, telemetry.revision, cdp.cdpState, cdp.matchedTurnFooters].join(':');
    return revision === data?.since ? { unchanged: true } : { ...telemetry, revision, cdp };
  }, 'GET');
  app.api('/api/usage-stats', async (data) => {
    const { cacheSurvivalByModel, ...stats } = await usageStatsCollector.readStats({
      forceRefresh: Boolean(data?.force === '1' || data?.force === true),
    });
    return { ...stats, prefs: settingsStore.read() };
  }, 'GET');
  app.api('/api/settings', () => settingsStore.read(), 'GET');
  app.api('/api/settings', (data) => settingsStore.update(data), 'POST');
  app.run();
}

if (isMain && (process.env.ANTIGRAVITY_LS_ADDRESS || process.env.ANTIGRAVITY_SIDECAR_WEB_PORT)) {
  injector = startMonitorInjector(getTelemetry);
  let stopping = false;
  const shutdown = async (reason) => {
    if (stopping) return;
    stopping = true;
    stopWatch();
    console.log('[agy-monitor] stopping:', reason);
    try { await Promise.allSettled([injector.stop(), usageStatsCollector.close(), codexQuotaMonitor.close()]); }
    finally { process.exit(0); }
  };
  const stopWatch = startSelfReloadWatcher(dirname(fileURLToPath(import.meta.url)), () => void shutdown('files changed'));
  for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => void shutdown(sig));
}
