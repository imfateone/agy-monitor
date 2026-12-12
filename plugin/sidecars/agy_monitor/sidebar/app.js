document.getElementById('view-usage').addEventListener('click', (e) => {
  const rBtn = e.target.closest('[data-urange]');
  if (rBtn) { usageRange = rBtn.dataset.urange; usageSelDay = ''; usageSelHour = -1; hideUsageTip(); renderUsage(true); return; }
  const cBtn = e.target.closest('[data-uchart]');
  if (cBtn) {
    const parts = cBtn.dataset.uchart.split(':');
    if (parts[0] === 'month') usageMonthChart = parts[1];
    else usageAllChart = parts[1];
    hideUsageTip();
    renderUsage(true);
    return;
  }
  const sBtn = e.target.closest('[data-ustack]');
  if (sBtn) { usageStackBy = sBtn.dataset.ustack; renderUsage(true); return; }
  const mBtn = e.target.closest('[data-umonth]');
  if (mBtn && !mBtn.disabled) {
    const dt = uParseYmd((usageMonthYm || '2026-11') + '-01');
    dt.setMonth(dt.getMonth() + Number(mBtn.dataset.umonth));
    usageMonthYm = uFmtYmd(dt).slice(0, 7);
    usageSelDay = '';
    renderUsage(true);
    return;
  }
  const dBtn = e.target.closest('[data-uday]');
  if (dBtn) { const d = dBtn.dataset.uday; usageSelDay = usageSelDay === d ? '' : d; renderUsage(true); return; }
  const hBtn = e.target.closest('[data-uhour]');
  if (hBtn) { const h = Number(hBtn.dataset.uhour); usageSelHour = usageSelHour === h ? -1 : h; renderUsage(true); return; }
  if (e.target.closest('#u-clear')) { usageSelDay = ''; usageSelHour = -1; renderUsage(true); }
});
document.getElementById('view-usage').addEventListener('mousemove', (e) => {
  const t = e.target.closest('[data-utip]');
  if (t) showUsageTip(t.dataset.utip, e.clientX, e.clientY);
  else hideUsageTip();
});
document.getElementById('view-usage').addEventListener('mouseleave', hideUsageTip);

document.getElementById('view-overview').addEventListener('click', (e) => {
  if (e.target.closest('button[data-cache-clock]') && lastData) {
    const mode = lastData.prefs?.cacheExpiryMode === 'elapsed' ? 'remaining' : 'elapsed';
    void saveSetting({ cacheExpiryMode: mode });
    return;
  }
  const btn = e.target.closest('.subtab-btn[data-overview-subtab]');
  if (!btn || !lastData) return;
  overviewSubTab = btn.dataset.overviewSubtab || 'summary';
  render(lastData, true);
});

document.getElementById('view-turns').addEventListener('click', (e) => {
  const btn = e.target.closest('.subtab-btn[data-turn-subtab]');
  if (!btn || !lastData) return;
  const idx = Number(btn.dataset.turnIdx);
  if (Number.isFinite(idx)) {
    turnSubTabs.set(idx, btn.dataset.turnSubtab || 'summary');
    render(lastData, true);
  }
});

for (const btn of document.querySelectorAll('.tab-btn')) {
  btn.addEventListener('click', () => {
    currentTab = btn.dataset.tab;
    syncConversation(apiParams().convId);
    refreshStatus();
    hideUsageTip();
    for (const b of document.querySelectorAll('.tab-btn')) b.setAttribute('aria-selected', String(b === btn));
    for (const v of document.querySelectorAll('.view')) v.hidden = v.id !== 'view-' + currentTab;
    if (currentTab === 'usage') {
      renderUsage(false);
      void refreshUsage();
    } else {
      if (lastData) render(lastData, true);
      void refresh(true);
    }
  });
}

let requestedConversation = null;
let conversationEpoch = 0;
let refreshQueued = false;
let nextRead = 0;
let latestPreferencesRead = 0;

function acceptReadPreferences(prefs, revision, request) {
  // Both endpoints return settings. A scan started before a newer telemetry
  // read must not undo a change made in another window (and vice versa).
  if (revision !== settingsRevision || revision % 2 || request <= latestPreferencesRead) return;
  latestPreferencesRead = request;
  acceptPreferences(prefs);
}

function syncConversation(convId) {
  if (requestedConversation === convId) return false;
  requestedConversation = convId;
  conversationEpoch++;
  lastConvId = '';
  lastTelemetryKey = '';
  lastData = null;
  lastOverviewHtml = lastTurnsHtml = '';
  turnSubTabs.clear();
  telemetryOkAt = null;
  telemetryFailed = quotaViewExpired = false;
  document.getElementById('view-overview').innerHTML = '';
  document.getElementById('view-turns').innerHTML = '';
  if (telemetryInFlight) refreshQueued = true;
  return true;
}

async function refreshUsage() {
  if (usageInFlight || document.hidden) return;
  usageInFlight = true;
  const request = ++nextRead;
  const revision = settingsRevision;
  try {
    const { token } = apiParams();
    const headers = token ? { 'X-Sidecar-Token': token } : {};
    const d = await fetchWithTimeout('/api/usage-stats', { headers }, 15000);
    if (!d || d.error) throw new Error('Usage stats unavailable');
    const { prefs, ...stats } = d;
    // A late scan may supply valid totals but never restore pre-save preferences.
    acceptReadPreferences(prefs, revision, request);
    if (stats.usageStatus !== 'stale' || !lastUsageData || stats.generatedAtMs >= lastUsageData.generatedAtMs) {
      lastUsageData = stats;
    }
    usageFailed = stats.usageStatus === 'stale';
    if (!usageFailed) usageOkAt = Date.now();
    if (currentTab === 'usage') renderUsage(false);
  } catch {
    usageFailed = true;
  } finally {
    usageInFlight = false;
    refreshStatus();
  }
}

async function refresh(forceReq = false) {
  if (!forceReq && document.hidden) return;
  const { token, convId } = apiParams();
  syncConversation(convId);
  if (telemetryInFlight) {
    if (forceReq) refreshQueued = true;
    return;
  }
  if (!forceReq && (currentTab === 'usage' || (currentTab === 'settings' && lastData && !telemetryFailed))) return;
  const request = ++nextRead;
  const epoch = conversationEpoch;
  const revision = settingsRevision;
  telemetryInFlight = true;
  try {
    const qs = new URLSearchParams();
    if (convId) qs.set('conversationId', convId);
    if (!forceReq && lastTelemetryKey) qs.set('since', lastTelemetryKey);
    const url = '/api/telemetry' + (qs.toString() ? '?' + qs.toString() : '');
    const headers = token ? { 'X-Sidecar-Token': token } : {};
    const d = await fetchWithTimeout(url, { headers }, 5000);
    syncConversation(apiParams().convId);
    if (epoch !== conversationEpoch || settingsRevision !== revision || revision % 2 !== 0) return;
    if (!d || d.error || (d.unchanged && !lastData)
        || (convId && (!d.unchanged || d.conversationId != null) && d.conversationId !== convId)) {
      throw new Error('Telemetry unavailable for this conversation');
    }
    acceptReadPreferences(d.prefs, revision, request);
    if (!d.unchanged) {
      const key = d.revision || '';
      if (forceReq || telemetryFailed || !key || key !== lastTelemetryKey) render(d);
      lastTelemetryKey = key;
    }
    telemetryOkAt = Date.now();
    telemetryFailed = false;
  } catch {
    if (epoch === conversationEpoch) telemetryFailed = true;
  } finally {
    syncConversation(apiParams().convId);
    telemetryInFlight = false;
    refreshStatus();
    if (refreshQueued) {
      refreshQueued = false;
      if (!document.hidden) void refresh(true);
    }
  }
}

function parseRgbColor(str) {
  const s = String(str || '').trim().toLowerCase();
  if (!s.startsWith('rgb')) return null;
  const i0 = s.indexOf('('), i1 = s.indexOf(')');
  if (i0 < 0 || i1 < i0) return null;
  const nums = s.slice(i0 + 1, i1).replace(/[/,]/g, ' ').trim().split(' ').filter(Boolean).map(Number);
  if (nums.length < 3 || nums.some(n => !Number.isFinite(n))) return null;
  if (nums.length >= 4 && nums[3] === 0) return null;
  return [nums[0], nums[1], nums[2]];
}

function syncHostTheme() {
  const root = document.documentElement;
  const cs = getComputedStyle(document.body);
  const rs = getComputedStyle(root);
  let rgb = parseRgbColor(cs.backgroundColor) || parseRgbColor(rs.backgroundColor);
  if (!rgb) {
    const bgVar = rs.getPropertyValue('--background').trim();
    rgb = parseRgbColor(bgVar);
    if (!rgb) {
      const hx = bgVar.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
      if (hx) {
        let h = hx[1];
        if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
        rgb = [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
      }
    }
  }
  const isDark = rgb
    ? (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) < 140
    : Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  const mode = isDark ? 'dark' : 'light';
  if (root.dataset.theme !== mode) root.dataset.theme = mode;
  if (root.style.colorScheme !== mode) root.style.colorScheme = mode;
}

syncHostTheme();
setTimeout(syncHostTheme, 150);
try {
  new MutationObserver(() => syncHostTheme()).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style', 'class', 'data-theme'],
  });
  if (window.matchMedia) {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncHostTheme);
  }
} catch {}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    syncConversation(apiParams().convId);
    refreshStatus();
    if (currentTab === 'usage') void refreshUsage();
    else void refresh(true);
  }
});

refresh(true);
setInterval(() => {
  if (document.hidden) return;
  refreshStatus();
  refreshOverviewClocks();
  void refresh();
}, 1000);
setInterval(() => {
  if (currentTab === 'usage') void refreshUsage();
}, 15000);
