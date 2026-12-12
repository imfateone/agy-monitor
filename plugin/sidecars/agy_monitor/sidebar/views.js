let currentTab = 'overview';
let overviewSubTab = 'summary';
const turnSubTabs = new Map();
let lastConvId = '';
let lastOverviewHtml = '';
let lastTurnsHtml = '';
let lastUsageHtml = '';
let lastData = null;
let lastUsageData = null;
let usageRange = 'month';
let usageMonthChart = 'calendar';
let usageAllChart = 'heatmap';
let usageStackBy = 'model';
let usageMonthYm = '';
let usageSelDay = '';
let usageSelHour = -1;
let usageTipMap = new Map();
let activeUsageTipKey = '';
let usageTipW = 0;
let usageTipH = 0;
let lastUsageSig = '';
let lastUsagePrefsKey = '';
let lastSettingsKey = '';
let lastTelemetryKey = '';
let lastLanguage = '';
let telemetryInFlight = false;
let usageInFlight = false;

function apiParams() {
  const sp = new URLSearchParams(window.location.search);
  const token = sp.get('token') || '';
  const convId = window.sidecar?.conversationId || sp.get('conversationId') || '';
  return { token, convId };
}

async function fetchWithTimeout(url, opts = {}, timeoutMs = 6000) {
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      ctrl?.abort();
      reject(new Error('Request timed out'));
    }, timeoutMs);
  });
  try {
    const request = (async () => {
      const res = await fetch(url, ctrl ? { ...opts, signal: ctrl.signal } : opts);
      if (!res.ok) throw new Error('Request failed: ' + res.status);
      // Fetch resolves at headers; keep the deadline active until JSON is consumed.
      return res.json();
    })();
    return await Promise.race([request, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

let settingsWrites = Promise.resolve();
let settingsRevision = 0;
let currentPrefs = null;
const failedSettings = new Set();
const settingLabels = {
  language: 'optLang', enableFooterBar: 'optFooter', enableTurnPills: 'optTurn',
  showQuotaInFooter: 'optFooterQuota', showQuotaInSidebar: 'optQuota',
  showCodexQuotaInSidebar: 'optCodexQuota', cacheExpiryMode: 'optCacheMode',
  cacheTtlPreset: 'optCacheTtl', showCostEstimate: 'optCost',
};

function acceptPreferences(prefs) {
  if (!prefs?.language) return;
  const changed = currentPrefs?.language !== prefs.language || currentPrefs?.showCostEstimate !== prefs.showCostEstimate;
  currentPrefs = prefs;
  if (lastData) lastData = { ...lastData, prefs };
  if (changed && lastUsageData) hideUsageTip();
}

function showNotice(id, text, role = 'status') {
  let notice = document.getElementById(id);
  if (!text) { notice?.remove?.(); return; }
  const overview = document.getElementById('view-overview');
  const parent = document.getElementById('view-settings')?.parentElement;
  if (!notice && parent) {
    notice = document.createElement('p');
    notice.id = id;
    notice.setAttribute('role', role);
    parent.insertBefore(notice, overview);
  }
  if (notice && notice.textContent !== text) notice.textContent = text;
}

function showSaveError(patch, failed) {
  for (const key of Object.keys(patch)) {
    if (failed) failedSettings.add(key);
    else failedSettings.delete(key);
  }
  const isEn = currentPrefs?.language === 'en';
  const labels = I18N[isEn ? 'en' : 'zh-CN'];
  const fields = [...failedSettings].map(key => labels?.[settingLabels[key]] || key).join(isEn ? ', ' : '、');
  showNotice('agy-settings-error', !fields ? '' : isEn
    ? 'Could not confirm the change. Check the setting and try again: ' + fields
    : '设置未能确认保存，请检查后重试：' + fields, 'alert');
}

let telemetryOkAt = null;
let usageOkAt = null;
let telemetryFailed = false;
let usageFailed = false;
let quotaViewExpired = false;

function refreshStatus() {
  const now = Date.now();
  const overdue = (at, ttl) => Number.isFinite(at) && (now < at || now - at >= ttl);
  const expired = overdue(telemetryOkAt, 60000);
  if (quotaViewExpired !== expired) {
    quotaViewExpired = expired;
    // Keep the raw snapshot: a successful "unchanged" reply can revalidate it.
    if (lastData && currentTab === 'overview') render(lastData, true);
  }
  const isEn = currentPrefs?.language === 'en';
  let text = '';
  if (currentTab === 'usage') {
    if (usageFailed || lastUsageData?.usageStatus === 'stale' || overdue(usageOkAt, 35000)) {
      if (!lastUsageData) text = isEn ? 'Usage unavailable. Retrying…' : '用量暂不可用，正在重试…';
      else {
        const at = lastUsageData.generatedAtMs;
        const when = Number.isFinite(at) ? new Date(at).toLocaleString(isEn ? 'en-US' : 'zh-CN') : '';
        text = (isEn ? 'Usage refresh failed. Showing saved data' : '用量刷新失败，显示上次数据') + (when ? ' · ' + when : '');
      }
    }
  } else if (telemetryFailed || (currentTab !== 'settings' && overdue(telemetryOkAt, 10000))) {
    text = lastData
      ? (isEn ? 'Monitor disconnected. Showing last known data.' : '监控连接中断，显示上次数据。')
      : (isEn ? 'Monitor unavailable. Retrying…' : '监控暂不可用，正在重试…');
  }
  showNotice('agy-refresh-status', text);
}

function saveSetting(patch) {
  // Serialize rapid changes; an old GET must not overwrite a newer POST.
  settingsWrites = settingsWrites.then(async () => {
    const { token } = apiParams();
    const headers = { 'Content-Type': 'application/json', ...(token ? { 'X-Sidecar-Token': token } : {}) };
    settingsRevision++;
    try {
      const prefs = await fetchWithTimeout('/api/settings', { method: 'POST', headers, body: JSON.stringify(patch) }, 5000);
      if (!prefs?.language || Object.entries(patch).some(([k, v]) => prefs[k] !== v)) {
        throw new Error('Settings update not confirmed');
      }
      acceptPreferences(prefs);
      if (lastData || currentTab === 'settings') render(lastData, true);
      else if (currentTab === 'usage' && lastUsageData) renderUsage(true);
      showSaveError(patch, false);
    } catch {
      if (lastData || currentTab === 'settings') render(lastData, true);
      showSaveError(patch, true);
    } finally {
      settingsRevision++;
      lastTelemetryKey = '';
      void refresh(true);
    }
  });
  return settingsWrites;
}

function renderModelCardHtml(m, L, isEn) {
  const pct = m.cacheHitPct != null ? Math.max(0, Math.min(100, m.cacheHitPct)) : 0;
  return '<div class="card">'
    + '<div class="card-head"><span class="card-title" style="min-width:0;flex:1">' + SVG_DB + '<span class="sub-name" title="' + esc(m.model) + '">' + esc(m.model) + '</span></span><span class="card-val">' + fmtExact(m.total) + ' tok</span></div>'
    + '<div class="bar"><span class="bar-seg" style="width:' + pct.toFixed(1) + '%;background:#3b82f6"></span></div>'
    + '<div class="rows">'
    + '<div class="row"><span class="row-k">' + L.reqCountLabel + '</span><span class="row-v">' + esc(L.reqsUnit(m.reqCount || 0)) + '</span></div>'
    + '<div class="row"><span class="row-k">' + L.cacheHit + '</span><span class="row-v">' + fmtPct(m.cacheHitPct, 1) + '</span></div>'
    + '<div class="row"><span class="row-k">' + L.uncachedIn + '</span><span class="row-v">' + fmtExact(m.uncached) + ' tok</span></div>'
    + '<div class="row"><span class="row-k">' + L.cachedRead + '</span><span class="row-v">' + fmtExact(m.cached) + ' tok</span></div>'
    + '<div class="row"><span class="row-k">' + L.output + '</span><span class="row-v">' + fmtExact(m.output) + ' tok</span></div>'
    + '<div class="divider"></div>'
    + '<div class="row"><span class="row-k">' + L.modelTime + '</span><span class="row-v">' + esc(fmtDur(m.modelSec || 0, isEn)) + '</span></div>'
    + '<div class="row"><span class="row-k">' + L.avgTtft + '</span><span class="row-v">' + esc(m.avgTtftSec != null ? fmtDur(m.avgTtftSec, isEn) : '—') + '</span></div>'
    + '<div class="row"><span class="row-k">' + L.outputTps + '</span><span class="row-v">' + esc(fmtTps(m.tps)) + '</span></div>'
    + '</div></div>';
}

function renderTurnModelsBlockHtml(mb, L, isEn) {
  return '<div class="mblocks">' + mb.map(m => {
    const pct = m.cacheHitPct != null ? Math.max(0, Math.min(100, m.cacheHitPct)) : 0;
    return '<div class="mblock">'
      + '<div class="mhead"><span class="mname" title="' + esc(m.model) + '">' + esc(m.model) + '</span><span class="mstat">' + fmtCompact(m.total) + ' tok · ' + esc(L.reqsUnit(m.reqCount || 0)) + '</span></div>'
      + '<div class="mbar"><span class="mbar-fill" style="width:' + pct.toFixed(1) + '%"></span></div>'
      + '<div class="rows" style="gap:5px;font-size:12px">'
      + '<div class="row"><span class="row-k">' + L.cacheHit + '</span><span class="row-v">' + fmtPct(m.cacheHitPct, 1) + '</span></div>'
      + '<div class="row"><span class="row-k">' + L.uncachedIn + '</span><span class="row-v">' + fmtExact(m.uncached) + ' tok</span></div>'
      + '<div class="row"><span class="row-k">' + L.cachedRead + '</span><span class="row-v">' + fmtExact(m.cached) + ' tok</span></div>'
      + '<div class="row"><span class="row-k">' + L.output + '</span><span class="row-v">' + fmtExact(m.output) + ' tok</span></div>'
      + '<div class="row"><span class="row-k">' + L.modelTime + '</span><span class="row-v">' + esc(fmtDur(m.modelSec || 0, isEn)) + '</span></div>'
      + '<div class="row"><span class="row-k">' + L.avgTtft + '</span><span class="row-v">' + esc(m.avgTtftSec != null ? fmtDur(m.avgTtftSec, isEn) : '—') + '</span></div>'
      + '<div class="row"><span class="row-k">' + L.outputTps + '</span><span class="row-v">' + esc(fmtTps(m.tps)) + '</span></div>'
      + '</div></div>';
  }).join('') + '</div>';
}

function renderQuotaWindows(buckets, isEn) {
  return parseQuotaBuckets(buckets, isEn).map(bucket => {
    const tone = bucket.pct <= 15 ? ' danger' : (bucket.pct <= 35 ? ' warn' : '');
    const reset = Number.isFinite(bucket.resetAtMs)
      ? '<span class="q-lbl" data-quota-reset="' + bucket.resetAtMs + '">' + esc(quotaResetDisplay(bucket.resetAtMs, isEn)) + '</span>'
      : '';
    return '<div class="row"><span class="row-k">' + esc(bucket.label) + ' ' + reset + '</span><span class="q-pct' + tone + '">' + bucket.pct + '%</span></div>'
      + '<div class="quota-meter"><span class="' + tone.trim() + '" style="width:' + bucket.pct + '%"></span></div>';
  }).join('');
}

function renderQuotaCard(d, L, isEn) {
  if (d.prefs?.showQuotaInSidebar === false || d.cloudPaygo) return '';
  const statusText = quotaStatusText(d, isEn);
  if (!d.quotaGroups?.length && !statusText) return '';
  const status = statusText ? '<div class="q-lbl" data-quota-status>' + esc(statusText) + '</div>' : '';
  const current = matchQuotaGroup(d.quotaGroups, d.session);
  const groups = (d.quotaGroups || []).map(group => {
    const windows = renderQuotaWindows(group.buckets, isEn);
    const active = group === current;
    return '<div class="quota-group" data-active="' + active + '" title="' + esc(group.description) + '">'
      + '<div class="row"><span class="quota-name">' + esc(group.displayName || L.quotaTitle) + '</span>'
      + (active ? '<span class="q-lbl">' + L.quotaActive + '</span>' : '') + '</div>' + (windows || '—') + '</div>';
  }).join('');
  const unavailable = !current && groups && (d.session?.model || d.session?.modelId)
    ? '<div class="q-lbl" data-quota-unavailable>' + L.quotaUnavailable + '</div>' : '';
  return '<div class="card"><div class="card-head"><span class="card-title">' + SVG_CTX + '<span>' + L.quotaTitle + '</span></span></div><div class="rows">' + status + unavailable + groups + '</div></div>';
}

function renderCodexQuotaCard(d, L, isEn) {
  const quota = d.codexQuota;
  if (d.prefs?.showCodexQuotaInSidebar === false || !quota) return '';
  const labels = { primary: L.primaryQuota, secondary: L.secondaryQuota };
  const groups = quota.groups.map(group => {
    const name = quota.groups.length > 1 || group.displayName !== 'Codex'
      ? '<span class="quota-name">' + esc(group.displayName) + '</span>' : '';
    const windows = renderQuotaWindows(group.buckets.map(bucket => Object.hasOwn(labels, bucket.window)
      ? { ...bucket, displayName: labels[bucket.window] } : bucket), isEn);
    return '<div class="quota-group">' + name + windows + '</div>';
  }).join('');
  const status = quota.status === 'loading' ? L.codexLoading
    : quota.status === 'stale' ? L.codexStale
    : quota.status === 'unavailable' ? L.codexUnavailable : '';
  const remaining = groups ? '<span class="q-lbl">' + L.codexRemaining + '</span>' : '';
  return '<div class="card" data-codex-quota><div class="card-head"><span class="card-title">' + SVG_CTX + '<span>' + L.codexQuotaTitle + '</span></span>' + remaining + '</div>'
    + '<div class="rows">' + (status ? '<div class="q-lbl">' + status + '</div>' : '') + groups + '</div></div>';
}

function refreshOverviewClocks() {
  if (!lastData || currentTab !== 'overview' || overviewSubTab !== 'summary') return;
  const overview = document.getElementById('view-overview');
  const cacheButton = overview.querySelector('[data-cache-clock]');
  if (cacheButton) {
    const reading = cacheExpiryDisplay(lastData);
    if (reading) {
      if (cacheButton.textContent !== reading.text) cacheButton.textContent = reading.text;
      const windowEnded = String(Boolean(reading.windowEnded));
      if (cacheButton.dataset.windowEnded !== windowEnded) cacheButton.dataset.windowEnded = windowEnded;
      if (cacheButton.dataset.cacheLevel !== reading.level) cacheButton.dataset.cacheLevel = reading.level;
      const title = reading.canSwitch
        ? reading.title + ' ' + I18N[lastData.prefs?.language === 'en' ? 'en' : 'zh-CN'].cacheToggle
        : reading.title;
      if (cacheButton.title !== title) cacheButton.title = title;
    }
  }
  updateQuotaResetTimes(overview, lastData.prefs?.language === 'en');
}

function render(d, force = false) {
  // Navigation may clear the conversation during a settings write. Rebuild
  // the controls from confirmed preferences without inventing telemetry.
  if (!d) {
    if (currentTab !== 'settings' || !currentPrefs) return;
    d = { prefs: currentPrefs };
  } else {
    if (!currentPrefs && d.prefs) currentPrefs = d.prefs;
    if (currentPrefs && d.prefs !== currentPrefs) d = { ...d, prefs: currentPrefs };
    lastData = d;
  }
  const isEn = d.prefs?.language === 'en';
  const language = isEn ? 'en' : 'zh-CN';
  const L = I18N[language];
  if (language !== lastLanguage) {
    lastLanguage = language;
    document.querySelector('[data-tab="overview"]').textContent = L.tabOverview;
    document.querySelector('[data-tab="turns"]').textContent = L.tabTurns;
    document.querySelector('[data-tab="usage"]').textContent = L.tabUsage;
    document.querySelector('[data-tab="settings"]').textContent = L.tabSettings;
  }

  if (d.conversationId && d.conversationId !== lastConvId) {
    lastConvId = d.conversationId;
    turnSubTabs.clear();
    lastOverviewHtml = '';
    lastTurnsHtml = '';
  }

  const s = d.session || {}, t = d.tokens || {}, c = d.context || {};
  const sessionModels = Array.isArray(s.modelBreakdown) ? s.modelBreakdown : [];
  if (overviewSubTab === 'models' && sessionModels.length === 0) overviewSubTab = 'summary';

  const settingsEl = document.getElementById('view-settings');
  if (currentTab === 'overview') {
    const cats = c.categories || [];
    const catSum = cats.reduce((a, b) => a + (b.tokens || 0), 0);
    const barDenom = c.maxTokens > 0 ? Math.max(c.maxTokens, catSum) : Math.max(1, catSum);
    const segs = cats.map(item => '<span class="bar-seg" style="width:' + Math.max(0.5, (item.tokens / barDenom) * 100).toFixed(2) + '%;background:' + esc(item.color) + '"></span>').join('');
    const catRows = cats.map(item => '<div class="row"><span class="row-k"><span class="dot" style="background:' + esc(item.color) + '"></span><span>' + esc(isEn ? item.en : item.zh) + '</span></span><span class="row-v">~' + fmtCompact(item.tokens) + '</span></div>').join('');

    const displayed = quotaViewExpired ? {
      ...d, quotaGroups: [], quotaStatus: 'unavailable',
      codexQuota: d.codexQuota ? { status: 'unavailable', groups: [] } : null,
    } : d;
    const quotaHtml = renderQuotaCard(displayed, L, isEn) + renderCodexQuotaCard(displayed, L, isEn);

    const cdp = d.cdp || {};
    const cdpBadge = cdp.cdpState === 'ok'
      ? '<span class="badge-ok">● ' + L.cdpOk + '</span><span>' + L.matchedFooters(cdp.matchedTurnFooters || 0) + '</span>'
      : '<span class="badge-warn">● ' + L.cdpOff + '</span>' + (['missing', 'unreachable'].includes(cdp.cdpState) ? '<div style="width:100%;margin-top:4px;line-height:1.45">' + esc(L.cdpHint) + '</div>' : '');

    const overviewTabsHtml = sessionModels.length > 0
      ? '<div class="subtabs" role="tablist">'
        + '<button type="button" class="subtab-btn" data-overview-subtab="summary" aria-selected="' + (overviewSubTab !== 'models') + '">' + L.subTabOverview + '</button>'
        + '<button type="button" class="subtab-btn" data-overview-subtab="models" aria-selected="' + (overviewSubTab === 'models') + '">' + esc(L.subTabModels(sessionModels.length)) + '</button>'
        + '</div>'
      : '';

    const sessSubVal = (s.subagentCount || 0) > 0
      ? L.subagentsSummary(s.subagentCount, s.subagentStepsCount || 0)
      : L.subagentsNone;
    const tokSubRow = (t.subagentTotal || 0) > 0
      ? '<div class="divider"></div><div class="row"><span class="row-k">' + L.inclSubagents + '</span><span class="row-v">' + fmtExact(t.subagentTotal) + ' tok (' + esc(L.subagentCountUnit(s.subagentCount || 0)) + ')</span></div>'
      : '';
    const cacheReading = cacheExpiryDisplay(d);
    let cacheRow = '';
    if (cacheReading) {
      const attrs = ' class="cache-clock" data-cache-clock data-cache-level="' + cacheReading.level
        + '" data-window-ended="' + Boolean(cacheReading.windowEnded) + '"';
      const label = esc(cacheReading.text);
      cacheRow = cacheReading.canSwitch
        ? '<button type="button"' + attrs + ' title="' + esc(cacheReading.title + ' ' + L.cacheToggle) + '">' + label + '</button>'
        : '<span' + attrs + ' title="' + esc(cacheReading.title) + '">' + label + '</span>';
    }

    let subagentsHtml = '';
    if (Array.isArray(d.subagents) && d.subagents.length > 0) {
      const saRows = d.subagents.map(sa => {
        const label = sa.role && sa.type && sa.role !== sa.type ? sa.role + ' (' + sa.type + ')' : (sa.role || sa.type || sa.id);
        const tip = (sa.model || sa.modelId || '') + ' · ' + fmtExact(sa.totalTokens || 0) + ' tok';
        const dot = sa.isStreaming ? '<span class="sub-live"></span>' : '';
        return '<div class="row" title="' + esc(tip) + '"><span class="row-k" style="min-width:0;flex:1">' + dot + '<span class="sub-name">' + esc(label) + '</span></span><span class="row-v">' + esc(L.subagentStepsTok(sa.stepsCount || 0, fmtCompact(sa.totalTokens || 0))) + '</span></div>';
      }).join('');
      subagentsHtml = '<div class="card"><div class="card-head"><span class="card-title">' + SVG_GAUGE + '<span>' + L.subagentDetailTitle + '</span></span><span class="card-val">' + esc(L.subagentCountUnit(d.subagents.length)) + ' · ' + fmtCompact(t.subagentTotal || 0) + ' tok</span></div><div class="rows">' + saRows + '</div></div>';
    }

    const summaryCardsHtml = quotaHtml
      + '<div class="card"><div class="card-head"><span class="card-title">' + SVG_GAUGE + '<span>' + L.sessionTitle + '</span></span><span class="card-val">' + esc(L.turnsSteps(s.turnsCount || 0, s.stepsCount || 0)) + '</span></div><div class="rows">'
      + '<div class="row"><span class="row-k">' + L.modelTime + '</span><span class="row-v">' + esc(fmtDur(s.modelSec, isEn)) + '</span></div>'
      + '<div class="row"><span class="row-k">' + L.toolTime + '</span><span class="row-v">' + esc(fmtDur(s.toolSec, isEn)) + '</span></div>'
      + '<div class="row"><span class="row-k">' + L.avgTtft + '</span><span class="row-v">' + esc(s.avgTtftSec != null ? fmtDur(s.avgTtftSec, isEn) : '—') + '</span></div>'
      + '<div class="row"><span class="row-k">' + L.outputTps + '</span><span class="row-v">' + esc(fmtTps(s.tps)) + '</span></div>'
      + '<div class="divider"></div>'
      + '<div class="row"><span class="row-k">' + L.compactions + '</span><span class="row-v">' + esc(L.timesUnit(s.compactionsCount || 0)) + '</span></div>'
      + '<div class="row"><span class="row-k">' + L.subagents + '</span><span class="row-v">' + esc(sessSubVal) + '</span></div>'
      + '</div></div>'
      + '<div class="card"><div class="card-head"><span class="card-title">' + SVG_DB + '<span>' + L.tokTitle + '</span></span><span class="card-val">' + fmtExact(t.total) + ' tok</span></div><div class="rows">'
      + '<div class="row"><span class="row-k">' + L.cacheHit + '</span><span class="row-v">' + fmtPct(t.cacheHitPct, 0) + '</span></div>'
      + '<div class="row"><span class="row-k">' + L.uncachedIn + '</span><span class="row-v">' + fmtExact(t.uncached) + ' tok</span></div>'
      + '<div class="row"><span class="row-k">' + L.cachedRead + '</span><span class="row-v">' + fmtExact(t.cached) + ' tok</span></div>'
      + '<div class="row"><span class="row-k">' + L.output + '</span><span class="row-v">' + fmtExact(t.output) + ' tok</span></div>'
      + cacheRow
      + tokSubRow
      + '</div></div>'
      + '<div class="card"><div class="card-head"><span class="card-title">' + L.ctxTitle + ' <b>' + (c.usedPct || 0) + '%</b></span><span class="card-val">~' + fmtCompact(c.usedTokens) + ' / ' + (c.maxTokens > 0 ? fmtCompact(c.maxTokens) : '--') + '</span></div>'
      + '<div class="bar">' + segs + '</div><div class="rows">' + catRows + '</div>'
      + (cats.length > 0 ? '<div style="font-size:11px;color:var(--muted-foreground);margin-top:6px;line-height:1.4">' + esc(L.ctxEstNote) + '</div>' : '')
      + '</div>'
      + subagentsHtml;

    const modelCardsHtml = sessionModels.length === 0
      ? '<div class="empty">' + L.emptyModels + '</div>'
      : sessionModels.map(m => renderModelCardHtml(m, L, isEn)).join('');

    const nextOverviewHtml = overviewTabsHtml
      + '<div class="cards">'
      + (overviewSubTab === 'models' ? modelCardsHtml : summaryCardsHtml)
      + '<div class="status-line">' + cdpBadge + '</div>'
      + '</div>';
    if (force || nextOverviewHtml !== lastOverviewHtml) {
      document.getElementById('view-overview').innerHTML = nextOverviewHtml;
      lastOverviewHtml = nextOverviewHtml;
    }
  }

  if (currentTab === 'turns') {
    const turns = (d.turns || []).filter(x => x.total > 0).slice().reverse();
    const nextTurnsHtml = turns.length === 0
      ? '<div class="empty">' + L.emptyTurns + '</div>'
      : '<div class="cards">' + turns.map(turn => {
        const mb = Array.isArray(turn.modelBreakdown) ? turn.modelBreakdown : [];
        const hasMulti = mb.length > 1;
        const tTab = hasMulti ? (turnSubTabs.get(turn.turnIndex) || 'summary') : 'summary';
        const turnTabsHtml = hasMulti
          ? '<div class="subtabs" role="tablist">'
            + '<button type="button" class="subtab-btn" data-turn-idx="' + turn.turnIndex + '" data-turn-subtab="summary" aria-selected="' + (tTab !== 'models') + '">' + L.subTabTurnSummary + '</button>'
            + '<button type="button" class="subtab-btn" data-turn-idx="' + turn.turnIndex + '" data-turn-subtab="models" aria-selected="' + (tTab === 'models') + '">' + esc(L.subTabModels(mb.length)) + '</button>'
            + '</div>'
          : '';
        const modelRows = hasMulti
          ? '<div class="row"><span class="row-k">' + L.modelLabel + '</span><span class="row-v">' + esc(L.modelsCount(mb.length)) + '</span></div>'
            + mb.map(m => '<div class="row subrow"><span class="row-k" title="' + esc(m.model) + '">' + esc(m.model) + '</span><span class="row-v">' + esc(L.reqsUnit(m.reqCount || 0)) + '</span></div>').join('')
          : '<div class="row"><span class="row-k">' + L.modelLabel + '</span><span class="row-v">' + esc(turn.model || turn.modelId || '—') + '</span></div>';
        const subTip = (turn.subagents || []).map(sa => (sa.role || sa.type) + ': ' + fmtExact(sa.totalTokens || 0) + ' tok (' + (sa.stepsCount || 0) + (isEn ? ' steps' : ' 步') + ')').join('\n');
        const subRow = (turn.subagentCount || 0) > 0
          ? '<div class="row"><span class="row-k">' + L.subagents + '</span><span class="row-v" title="' + esc(subTip) + '">' + esc(L.subagentTurnSummary(turn.subagentCount, fmtCompact(turn.subagentTokens || 0), turn.subagentSteps || 0)) + '</span></div>'
          : '';
        const compRow = (turn.compactionsCount || 0) > 0
          ? '<div class="row"><span class="row-k">' + L.compactions + '</span><span class="row-v">' + esc(L.timesUnit(turn.compactionsCount)) + '</span></div>'
          : '';
        const turnBody = tTab === 'models'
          ? renderTurnModelsBlockHtml(mb, L, isEn)
          : '<div class="rows">'
            + modelRows
            + '<div class="row"><span class="row-k">' + L.cacheHit + '</span><span class="row-v">' + fmtPct(turn.cacheHitPct, 1) + '</span></div>'
            + '<div class="row"><span class="row-k">' + L.uncachedIn + '</span><span class="row-v">' + fmtExact(turn.uncached) + ' tok</span></div>'
            + '<div class="row"><span class="row-k">' + L.cachedRead + '</span><span class="row-v">' + fmtExact(turn.cached) + ' tok</span></div>'
            + '<div class="row"><span class="row-k">' + L.output + '</span><span class="row-v">' + fmtExact(turn.output) + ' tok</span></div>'
            + '<div class="divider"></div>'
            + '<div class="row"><span class="row-k">' + L.turnSteps + '</span><span class="row-v">' + esc(L.stepsUnit(turn.stepsCount || 0)) + '</span></div>'
            + subRow
            + '<div class="row"><span class="row-k">' + L.modelTime + '</span><span class="row-v">' + esc(fmtDur(turn.modelSec || 0, isEn)) + '</span></div>'
            + '<div class="row"><span class="row-k">' + L.toolTime + '</span><span class="row-v">' + esc(fmtDur(turn.toolSec || 0, isEn)) + '</span></div>'
            + '<div class="row"><span class="row-k">' + L.avgTtft + '</span><span class="row-v">' + esc(turn.avgTtftSec != null ? fmtDur(turn.avgTtftSec, isEn) : '—') + '</span></div>'
            + '<div class="row"><span class="row-k">' + L.outputTps + '</span><span class="row-v">' + esc(fmtTps(turn.tps)) + '</span></div>'
            + compRow
            + '</div>';
        return '<div class="card">'
          + '<div class="card-head"><span class="card-title">' + SVG_DB + '<span>' + esc(L.turnHeader(turn.turnIndex)) + '</span></span><span class="card-val">' + fmtExact(turn.total) + ' tok</span></div>'
          + turnTabsHtml
          + turnBody
          + '</div>';
      }).join('') + '</div>';
    if (force || nextTurnsHtml !== lastTurnsHtml) {
      document.getElementById('view-turns').innerHTML = nextTurnsHtml;
      lastTurnsHtml = nextTurnsHtml;
    }
  }

  const settingsKey = currentTab === 'settings' ? JSON.stringify(d.prefs) : '';
  if (currentTab === 'settings' && (force || !settingsEl.innerHTML || settingsKey !== lastSettingsKey)) {
    lastSettingsKey = settingsKey;
    const p = d.prefs || {};
    const options = (values, selected) => values.map(([value, label]) =>
      '<option value="' + value + '"' + (value === selected ? ' selected' : '') + '>' + esc(label) + '</option>').join('');
    settingsEl.innerHTML = '<div class="card">'
      + '<div class="setting-row"><label for="opt-footer"><div>' + L.optFooter + '</div><div class="setting-desc">' + L.optFooterDesc + '</div></label><input id="opt-footer" type="checkbox"' + (p.enableFooterBar !== false ? ' checked' : '') + ' /></div>'
      + '<div class="setting-row"><label for="opt-footer-quota">' + L.optFooterQuota + '</label><input id="opt-footer-quota" type="checkbox"' + (p.showQuotaInFooter !== false ? ' checked' : '') + ' /></div>'
      + '<div class="setting-row"><label for="opt-turn"><div>' + L.optTurn + '</div><div class="setting-desc">' + L.optTurnDesc + '</div></label><input id="opt-turn" type="checkbox"' + (p.enableTurnPills !== false ? ' checked' : '') + ' /></div>'
      + '<div class="setting-row"><label for="opt-quota">' + L.optQuota + '</label><input id="opt-quota" type="checkbox"' + (p.showQuotaInSidebar !== false ? ' checked' : '') + ' /></div>'
      + '<div class="setting-row"><label for="opt-codex-quota">' + L.optCodexQuota + '</label><input id="opt-codex-quota" type="checkbox"' + (p.showCodexQuotaInSidebar !== false ? ' checked' : '') + ' /></div>'
      + '<div class="setting-row"><label for="opt-cache-mode">' + L.optCacheMode + '</label><select id="opt-cache-mode">'
      + options([['remaining', L.cacheRemaining], ['elapsed', L.cacheElapsed], ['off', L.cacheOff]], p.cacheExpiryMode || 'remaining') + '</select></div>'
      + '<div class="setting-row"><label for="opt-cache-ttl">' + L.optCacheTtl + '</label><select id="opt-cache-ttl">'
      + options([['auto', L.cacheAuto], ['5m', '5m'], ['10m', '10m'], ['30m', '30m'], ['1h', '1h']], p.cacheTtlPreset || 'auto') + '</select></div>'
      + '<div class="setting-row"><label for="opt-cost"><div>' + L.optCost + '</div><div class="setting-desc">' + L.optCostDesc + '</div></label><input id="opt-cost" type="checkbox"' + (p.showCostEstimate !== false ? ' checked' : '') + ' /></div>'
      + '<div class="setting-row"><label for="opt-lang">' + L.optLang + '</label><select id="opt-lang"><option value="zh-CN"' + (p.language !== 'en' ? ' selected' : '') + '>简体中文</option><option value="en"' + (p.language === 'en' ? ' selected' : '') + '>English</option></select></div>'
      + '</div>';
    document.getElementById('opt-footer').addEventListener('change', e => saveSetting({ enableFooterBar: e.target.checked }));
    document.getElementById('opt-footer-quota').addEventListener('change', e => saveSetting({ showQuotaInFooter: e.target.checked }));
    document.getElementById('opt-turn').addEventListener('change', e => saveSetting({ enableTurnPills: e.target.checked }));
    document.getElementById('opt-quota').addEventListener('change', e => saveSetting({ showQuotaInSidebar: e.target.checked }));
    document.getElementById('opt-codex-quota').addEventListener('change', e => saveSetting({ showCodexQuotaInSidebar: e.target.checked }));
    document.getElementById('opt-cache-mode').addEventListener('change', e => saveSetting({ cacheExpiryMode: e.target.value }));
    document.getElementById('opt-cache-ttl').addEventListener('change', e => saveSetting({ cacheTtlPreset: e.target.value }));
    document.getElementById('opt-cost').addEventListener('change', e => saveSetting({ showCostEstimate: e.target.checked }));
    document.getElementById('opt-lang').addEventListener('change', e => saveSetting({ language: e.target.value }));
  }
  const uPrefsKey = (d.prefs?.language === 'en' ? 'en' : 'zh') + '|' + (d.prefs?.showCostEstimate !== false ? '1' : '0');
  if (currentTab === 'usage' && lastUsageData && uPrefsKey !== lastUsagePrefsKey) renderUsage(false);
}
