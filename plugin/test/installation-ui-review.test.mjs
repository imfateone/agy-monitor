import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSettingsStore } from '../sidecars/agy_monitor/settings.mjs';
import { renderSidebarHtml } from '../sidecars/agy_monitor/ui.mjs';
import { codexChildEnv } from '../sidecars/agy_monitor/codex_quota.mjs';

const asset = path => readFileSync(new URL('../sidecars/agy_monitor/' + path, import.meta.url), 'utf8');

test('bad patches and unreadable preferences do not re-enable disabled quota access', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-settings-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'settings.json');
  const store = createSettingsStore(file);
  const saved = store.update({ language: 'en', showCodexQuotaInSidebar: false });
  for (const bad of [null, [], 'bad', { showCodexQuotaInSidebar: 'false' }, { language: 'xx' }]) {
    assert.throws(() => store.update(bad), TypeError);
    assert.deepEqual(store.read(), saved);
  }
  for (const corrupt of ['{', '{"showCodexQuotaInSidebar":"false"}']) {
    writeFileSync(file, corrupt);
    assert.deepEqual(store.read(), saved);
    assert.equal(createSettingsStore(file).read().showCodexQuotaInSidebar, false);
    assert.throws(() => store.update({ language: 'zh-CN' }));
    assert.equal(readFileSync(file, 'utf8'), corrupt);
  }
  writeFileSync(file, JSON.stringify({ ...saved, language: 'zh-CN' }));
  assert.equal(store.read().language, 'zh-CN');
  assert.equal(store.read().showCodexQuotaInSidebar, false);
});

test('Codex children receive only CLI environment variables, not host credentials', () => {
  const expected = { Path: 'bin', HOME: 'home', CODEX_HOME: 'codex', NO_PROXY: 'localhost', SystemRoot: 'win' };
  assert.deepEqual(codexChildEnv({
    ...expected,
    ANTIGRAVITY_CSRF_TOKEN: 'mock',
    antigravity_ls_address: 'local',
    ANTIGRAVITY_SIDECAR_TOKEN: 'mock',
    OPENAI_API_KEY: 'mock',
    UNRELATED_KEY: 'mock',
  }), expected);
});

function sidebar(fetch) {
  let error, html = '', checked, rebuilds = 0;
  const settings = {
    get innerHTML() { return html; },
    set innerHTML(value) {
      rebuilds++;
      html = value;
      checked = /id="opt-codex-quota" type="checkbox" checked/.test(value);
    },
    parentElement: { insertBefore(node) { error = node; } },
  };
  const control = { addEventListener() {} };
  const initial = { conversationId: 'a', prefs: { language: 'en', showCodexQuotaInSidebar: true } };
  const ctx = vm.createContext({
    initial, fetch, AbortController, setTimeout, clearTimeout, URLSearchParams,
    document: {
      querySelector: () => ({}),
      createElement: () => ({ setAttribute() {}, remove() { error = undefined; } }),
      getElementById: id => id === 'view-settings' ? settings : id === 'agy-settings-error' ? error : control,
    },
    window: { location: { search: '' } }, I18N: { en: {} }, esc: String,
    refresh: () => vm.runInContext('render(lastData, true)', ctx),
  });
  vm.runInContext(asset('sidebar/views.js') + '\ncurrentTab = "settings"; render(initial);', ctx);
  return {
    run: source => vm.runInContext(source, ctx),
    toggle: () => { checked = !checked; return ctx.saveSetting({ showCodexQuotaInSidebar: checked }); },
    current: () => ({ checked, rebuilds, error: error?.textContent }),
  };
}

test('failed preferences POST resets checkbox and reports failure, successful retry clears it', async () => {
  let success = false;
  const view = sidebar(async () => ({
    ok: success, status: success ? 200 : 500,
    json: async () => ({ language: 'en', showCodexQuotaInSidebar: false }),
  }));
  await view.toggle();
  assert.equal(view.current().checked, true);
  assert.match(view.current().error, /try again/i);
  success = true;
  await view.toggle();
  assert.equal(view.current().checked, false);
  assert.equal(view.current().error, undefined);
});

test('sidebar deadline includes a stalled body after successful HTTP headers', { timeout: 2000 }, async () => {
  let signal;
  const view = sidebar(async (_url, opts) => {
    signal = opts.signal;
    return { ok: true, json: () => new Promise(() => {}) };
  });
  await assert.rejects(view.run("fetchWithTimeout('/api/telemetry', {}, 25)"), /timed out/);
  assert.equal(signal.aborted, true);
});

test('renderer drops late conversation payloads and clears old cards on navigation', () => {
  const loc = { pathname: '/c/11111111-1111-1111-1111-111111111111', href: 'https://localhost/' };
  const ctx = vm.createContext({
    location: loc,
    document: {
      addEventListener() {}, removeEventListener() {}, querySelector() { return null; },
      querySelectorAll() { return []; }, getElementById() { return null; },
    },
    MutationObserver: class { disconnect() {} }, clearTimeout,
  });
  vm.runInContext(asset('injector_runtime/runtime.js') + '\ninstallRuntime(42, "fixture");', ctx);
  const deck = ctx.__agyMonitorDeck;
  const first = loc.pathname;
  const data = { conversationId: first.slice(3), prefs: { enableTurnPills: false } };
  assert.equal(deck.apply(data, first, 42), true);
  loc.pathname = '/c/22222222-2222-2222-2222-222222222222';
  assert.equal(deck.readState(42).hasData, false);
  assert.equal(deck.apply(data, first, 42), false);
  assert.equal(deck.apply(data, loc.pathname, 42), false);
  assert.equal(deck.apply({ ...data, conversationId: loc.pathname.slice(3) }, loc.pathname, 42), true);
  deck.dispose();
});

const settle = () => new Promise(setImmediate);
const ok = data => ({ ok: true, json: async () => data });
const initialPrefs = { language: 'en', showCostEstimate: true, showCodexQuotaInSidebar: true };
function telemetry(id = 'A', fraction = 0.8, prefs = initialPrefs) {
  return {
    conversationId: id, revision: id + ':' + fraction, prefs, session: { model: 'Example' },
    tokens: { total: 123 }, quotaStatus: 'ready',
    quotaGroups: [{ displayName: 'Example', buckets: [{ window: '5h', remainingFraction: fraction }] }],
    codexQuota: { status: 'ready', groups: [{ displayName: 'Codex', buckets: [{ window: '5h', remainingFraction: 0.45 }] }] },
  };
}
function usageSnapshot(total, generatedAtMs, status = 'ready', prefs = initialPrefs) {
  return { prefs, generatedAtMs, usageStatus: status, todayYmd: '2026-06-01', days: { '2026-06-01': { total } } };
}

// Run the full delivered script, including tab handlers and polling, with
// synthetic time, DOM and HTTP only. No real requests or long-running timers.
async function mountSidebar(fetch) {
  let now = 1_800_000_000_000;
  const nodes = new Map(), intervals = new Map();
  const tabs = ['overview', 'turns', 'usage', 'settings'];
  const parentElement = { insertBefore(node) { nodes.set(node.id, node); } };
  const make = id => ({
    id, parentElement, dataset: {}, style: {}, innerHTML: '', handlers: {},
    setAttribute() {}, addEventListener(type, fn) { this.handlers[type] = fn; },
    remove() { nodes.delete(this.id); }, querySelector() { return null; }, querySelectorAll() { return []; },
  });
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, make(id));
    return nodes.get(id);
  };
  const buttons = tabs.map(tab => Object.assign(node('tab-' + tab), { dataset: { tab } }));
  const document = {
    documentElement: node('root'), body: node('body'), hidden: false,
    createElement: () => make(''), addEventListener() {},
    getElementById: id => id.startsWith('agy-') ? nodes.get(id) : node(id),
    querySelector: selector => node(selector),
    querySelectorAll: selector => selector === '.tab-btn' ? buttons : tabs.map(tab => node('view-' + tab)),
  };
  const sidecar = { conversationId: 'A' };
  const ctx = vm.createContext({
    document, window: { sidecar, location: { search: '' } },
    getComputedStyle: () => ({ backgroundColor: 'rgb(255,255,255)' }),
    Date: class extends Date { static now() { return now; } },
    setInterval(fn, ms) { intervals.set(ms, fn); },
    setTimeout(fn, ms) { return ms === 150 ? undefined : setTimeout(fn, ms); },
    clearTimeout, AbortController, URLSearchParams, fetch,
  });
  vm.runInContext(renderSidebarHtml().match(/<script>([\s\S]*)<\/script>/)[1], ctx);
  await settle();
  return {
    sidecar, change: ctx.saveSetting, refresh: ctx.refresh, usage: ctx.refreshUsage,
    tick: async ms => { now += ms; intervals.get(1000)(); await settle(); },
    open: async tab => { node('tab-' + tab).handlers.click(); await settle(); },
    html: tab => node('view-' + tab).innerHTML,
    status: () => nodes.get('agy-refresh-status')?.textContent || '',
    error: () => nodes.get('agy-settings-error')?.textContent || '',
  };
}

test('sidebar clears both old views during navigation and ignores delayed or mismatched telemetry', async () => {
  let next = ok(telemetry());
  const ui = await mountSidebar(() => next);
  assert.match(ui.html('overview'), /80%/);
  await ui.open('turns');
  assert.match(ui.html('turns'), /No completed turns/);
  await ui.open('overview');
  let finish;
  next = new Promise(resolve => { finish = resolve; });
  const pending = ui.refresh();
  ui.sidecar.conversationId = 'B';
  await ui.tick(1000);
  assert.equal(ui.html('overview'), '');
  assert.equal(ui.html('turns'), '');
  next = ok(telemetry('A')); // the next request for B also gets a mismatched payload
  finish(ok(telemetry('A')));
  await pending;
  await settle();
  assert.equal(ui.html('overview'), '');
  assert.match(ui.status(), /unavailable/i);
  next = ok(telemetry('B', 0.32));
  await ui.refresh();
  assert.match(ui.html('overview'), /32%/);
  assert.doesNotMatch(ui.html('overview'), /80%/);
  assert.equal(ui.status(), '');
});

test('successful unchanged replies count as heartbeats; offline quotas expire and revalidate on recovery', async () => {
  let reply = ok(telemetry());
  const ui = await mountSidebar(() => reply);
  reply = ok({ unchanged: true });
  await ui.tick(55000);
  await ui.tick(6000);
  assert.match(ui.html('overview'), /80%/);
  assert.equal(ui.status(), '');
  for (const recovery of [ok({ unchanged: true }), ok(telemetry('A', 0.32))]) {
    reply = { ok: false, status: 503 };
    await ui.tick(1000);
    assert.match(ui.status(), /disconnected/i);
    await ui.tick(60000);
    assert.doesNotMatch(ui.html('overview'), /80%|45%/);
    reply = recovery;
    await ui.tick(1000);
    assert.equal(ui.status(), '');
    assert.match(ui.html('overview'), /45%/);
  }
  assert.match(ui.html('overview'), /32%/);
  assert.doesNotMatch(ui.html('overview'), /80%/);
});

test('usage distinguishes initial failure, saved scan and disconnected sidebar, then recovers', async () => {
  let history = { ok: false, status: 500 };
  const ui = await mountSidebar(url => url.includes('usage-stats') ? history : ok(telemetry()));
  await ui.open('usage');
  assert.match(ui.status(), /Usage unavailable/);
  assert.doesNotMatch(ui.html('usage'), /0 tok/);
  history = ok(usageSnapshot(581, 1000, 'stale'));
  await ui.usage();
  assert.match(ui.html('usage'), /581 tok/);
  history = ok(usageSnapshot(594, 1000, 'stale'));
  await ui.usage();
  assert.match(ui.html('usage'), /594 tok/);
  assert.match(ui.status(), /Showing saved data/);
  history = ok(usageSnapshot(630, 2000));
  await ui.usage();
  assert.equal(ui.status(), '');
  history = { ok: false, status: 503 };
  await ui.usage();
  assert.match(ui.status(), /Showing saved data/);
  assert.match(ui.html('usage'), /630 tok/);
  history = ok(usageSnapshot(705, 3000));
  await ui.usage();
  assert.equal(ui.status(), '');
  assert.match(ui.html('usage'), /705 tok/);
});

test('delayed usage GET cannot undo confirmed settings in cached or refreshed history', async () => {
  let prefs = initialPrefs, history = ok(usageSnapshot(200, 1000));
  const ui = await mountSidebar((url, opts) => {
    if (url.includes('usage-stats')) return history;
    if (url === '/api/settings') {
      prefs = { ...prefs, ...JSON.parse(opts.body) };
      return ok(prefs);
    }
    return ok(telemetry('A', 0.8, prefs));
  });
  await ui.open('usage');
  assert.match(ui.html('usage'), /Est\. API Cost/);
  let finish;
  history = new Promise(resolve => { finish = resolve; });
  const pending = ui.usage();
  await ui.open('settings');
  await ui.change({ showCostEstimate: false });
  await ui.change({ language: 'zh-CN' });
  await ui.open('usage');
  assert.match(ui.html('usage'), /汇总用量/);
  assert.doesNotMatch(ui.html('usage'), /Est\. API Cost|等效费用/);
  finish(ok(usageSnapshot(340, 2000)));
  await pending;
  assert.match(ui.html('usage'), /340 tok/);
  assert.match(ui.html('usage'), /汇总用量/);
  assert.doesNotMatch(ui.html('usage'), /Est\. API Cost|等效费用/);
});

test('an unrelated save does not dismiss an earlier failed field and a dropped GET is retried', async () => {
  let prefs = initialPrefs, fail = true, delayed, reads = 0;
  const ui = await mountSidebar((url, opts) => {
    if (url === '/api/settings') {
      const patch = JSON.parse(opts.body);
      if (fail && 'showCodexQuotaInSidebar' in patch) return { ok: false, status: 500 };
      prefs = { ...prefs, ...patch };
      return ok(prefs);
    }
    reads++;
    return delayed || ok(telemetry('A', 0.8, prefs));
  });
  await ui.open('settings');
  let finish;
  delayed = new Promise(resolve => { finish = resolve; });
  const pending = ui.refresh(true);
  const before = reads;
  await Promise.all([
    ui.change({ showCodexQuotaInSidebar: false }),
    ui.change({ showCostEstimate: false }),
  ]);
  delayed = null;
  finish(ok(telemetry()));
  await pending;
  await settle();
  assert.equal(reads, before + 1);
  assert.match(ui.error(), /Show Codex limits/);
  assert.match(ui.html('settings'), /id="opt-codex-quota" type="checkbox" checked/);
  assert.doesNotMatch(ui.html('settings'), /id="opt-cost" type="checkbox" checked/);
  fail = false;
  await ui.change({ showCodexQuotaInSidebar: false });
  assert.equal(ui.error(), '');
  assert.doesNotMatch(ui.html('settings'), /id="opt-codex-quota" type="checkbox" checked/);
});

test('an old history request cannot overwrite newer preferences observed in a different window', async () => {
  let finish;
  let history = new Promise(resolve => { finish = resolve; });
  let reply = ok(telemetry());
  const ui = await mountSidebar(url => url.includes('usage-stats') ? history : reply);
  await ui.open('usage');
  reply = ok(telemetry('A', 0.6, { ...initialPrefs, showCostEstimate: false, language: 'zh-CN' }));
  await ui.open('overview');
  finish(ok(usageSnapshot(234, 500)));
  await settle();
  reply = ok({ unchanged: true });
  await ui.tick(1000);
  history = { ok: false, status: 503 };
  await ui.open('usage');
  assert.match(ui.html('usage'), /汇总用量/);
  assert.doesNotMatch(ui.html('usage'), /Est\. API Cost|等效费用/);
});

test('failed settings save after navigation resets controls even if telemetry is offline', async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  let offline = false;
  const ui = await mountSidebar(url => url === '/api/settings' ? pending : offline ? { ok: false, status: 503 } : ok(telemetry()));
  await ui.open('settings');
  const save = ui.change({ showCodexQuotaInSidebar: false });
  offline = true;
  ui.sidecar.conversationId = 'B';
  await ui.tick(1000);
  finish({ ok: false, status: 500 });
  await save;
  await settle();
  assert.match(ui.error(), /Show Codex limits/);
  assert.match(ui.html('settings'), /id="opt-codex-quota" type="checkbox" checked/);
  assert.equal(ui.html('overview'), '');
});
