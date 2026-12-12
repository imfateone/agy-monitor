import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { getClientFormattersScript } from './pb.mjs';
import { getMonitorDisplayScript } from './monitor_display.mjs';
import { matchTurnBarsToCompleted, parseRelativeAgeMs } from './injector_runtime/turn_match.mjs';

export { matchTurnBarsToCompleted, parseRelativeAgeMs };

const INTERVAL_MS = 1000;
const INSTANCE_TS = Date.now();
const PORT_FILE =
  process.platform === 'darwin'
    ? join(homedir(), 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort')
    : process.platform === 'win32'
      ? join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Antigravity', 'DevToolsActivePort')
      : join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'Antigravity', 'DevToolsActivePort');

const readRuntimeAsset = (relPath) => readFileSync(new URL(`./injector_runtime/${relPath}`, import.meta.url), 'utf8');

const POPOVER_CSS = readRuntimeAsset('popover.css');
const FOOTER_CSS = readRuntimeAsset('footer.css');
const TURN_PILL_CSS = readRuntimeAsset('turn_pill.css');
const RUNTIME_LABELS_JS = readRuntimeAsset('labels.js');
const RUNTIME_CARDS_JS = readRuntimeAsset('cards.js');
const RUNTIME_MAIN_JS = readRuntimeAsset('runtime.js');

export function buildRuntimeBundle(owner = INSTANCE_TS) {
  const sharedSource = [
    `const POPOVER_CSS = ${JSON.stringify(POPOVER_CSS)};`,
    `const FOOTER_CSS = ${JSON.stringify(FOOTER_CSS)};`,
    `const TURN_PILL_CSS = ${JSON.stringify(TURN_PILL_CSS)};`,
    getClientFormattersScript(),
    getMonitorDisplayScript(),
    parseRelativeAgeMs.toString(),
    matchTurnBarsToCompleted.toString(),
    RUNTIME_LABELS_JS,
    RUNTIME_CARDS_JS,
  ].join('\n');
  const hash = createHash('sha256').update(sharedSource + '\n' + RUNTIME_MAIN_JS).digest('hex').slice(0, 16);
  const code = `(()=>{\n${sharedSource}\n${RUNTIME_MAIN_JS}\nreturn installRuntime(${Number(owner)}, ${JSON.stringify(hash)});\n})()`;
  return { code, hash };
}

export function startMonitorInjector(getPayload, options = {}) {
  const owner = options.instanceTs ?? INSTANCE_TS;
  const bundle = buildRuntimeBundle(owner);
  const sockets = new Map();
  const backoffUntil = new Map();
  let cachedPages = [];
  let lastListAt = 0;
  let lastPort = '';
  let listFailCount = 0;
  let cdpState = 'unknown';
  let matchedTurnFooters = 0;
  let stopped = false;
  let busy = false;

  const retire = (entry, id) => {
    if (entry.closed) return;
    entry.closed = true;
    for (const cb of entry.pending.values()) cb(undefined);
    entry.pending.clear();
    try { entry.ws.close(); } catch {}
    if (sockets.get(id) === entry) sockets.delete(id);
  };

  const retireAll = () => {
    for (const [id, entry] of [...sockets]) retire(entry, id);
  };

  const connect = async target => {
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    const entry = { ws, pending: new Map(), nextId: 1, lastPayload: '', lastRevision: '', lastPath: '', consecutiveTimeouts: 0 };
    await new Promise((resolve, reject) => {
      const fail = msg => { clearTimeout(timer); retire(entry, target.id); reject(new Error(msg)); };
      const timer = setTimeout(() => fail('ws timeout'), 3000);
      ws.onopen = () => { clearTimeout(timer); resolve(); };
      ws.onerror = () => fail('ws error');
    });
    if (stopped) { retire(entry, target.id); throw new Error('stopped'); }
    ws.onmessage = ev => {
      try {
        const msg = JSON.parse(ev.data);
        const cb = entry.pending.get(msg.id);
        if (cb) { entry.pending.delete(msg.id); cb(msg); }
      } catch {}
    };
    ws.onclose = () => retire(entry, target.id);
    sockets.set(target.id, entry);
    return entry;
  };

  const evaluate = (entry, expression, targetId = '') => new Promise(resolve => {
    if (entry.ws.readyState !== 1) return resolve(undefined);
    const id = entry.nextId++;
    const timer = setTimeout(() => {
      entry.pending.delete(id);
      entry.consecutiveTimeouts = (entry.consecutiveTimeouts || 0) + 1;
      if (entry.consecutiveTimeouts >= 2 && targetId) {
        retire(entry, targetId);
        backoffUntil.set(targetId, Date.now() + 5000);
      }
      resolve(undefined);
    }, 3000);
    entry.pending.set(id, msg => {
      clearTimeout(timer);
      entry.consecutiveTimeouts = 0;
      resolve(msg?.result?.result?.value);
    });
    try { entry.ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true } })); }
    catch { clearTimeout(timer); entry.pending.delete(id); resolve(undefined); }
  });

  const diagEnabled = Boolean(options.diagFile || process.env.AGY_MONITOR_DEBUG === '1');
  const diagPath = options.diagFile || join(homedir(), '.gemini', 'config', 'agy-monitor', 'diag.json');
  let lastDiagJson = '';
  let lastTargetSummary = [];
  const writeDiag = (pagesReport) => {
    if (!diagEnabled) return;
    try {
      const json = JSON.stringify({ updatedAt: new Date().toISOString(), pid: process.pid, owner, cdpState, matchedTurnFooters, targets: lastTargetSummary, pages: pagesReport }, null, 2);
      if (json !== lastDiagJson) {
        lastDiagJson = json;
        mkdirSync(dirname(diagPath), { recursive: true });
        writeFileSync(diagPath, json, 'utf8');
      }
    } catch {}
  };

  const listPages = async () => {
    if (cachedPages.length && Date.now() - lastListAt < 4000) return cachedPages;
    let port;
    try { port = readFileSync(options.portFile || PORT_FILE, 'utf8').split(/\r?\n/)[0].trim(); }
    catch {
      cdpState = 'missing';
      lastPort = '';
      listFailCount++;
      cachedPages = [];
      retireAll();
      return [];
    }
    if (lastPort && port !== lastPort) {
      cachedPages = [];
      retireAll();
    }
    lastPort = port;
    try {
      const cdpPort = Number(port);
      if (!/^\d{1,5}$/.test(port) || cdpPort < 1 || cdpPort > 65535) throw new Error('Invalid CDP port');
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`, {
        redirect: 'error',
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const targets = await res.json();
      lastTargetSummary = targets.map(t => ({ type: t.type, url: String(t.url || '').split('?')[0].slice(0, 120) }));
      cachedPages = targets.filter(target => {
        if (target.type !== 'page' || !/^https?:\/\/127\.0\.0\.1:\d+\//.test(target.url || '')) return false;
        const socketUrl = typeof target.webSocketDebuggerUrl === 'string' && URL.parse(target.webSocketDebuggerUrl);
        return socketUrl?.protocol === 'ws:' && socketUrl.hostname === '127.0.0.1'
          && Number(socketUrl.port || '80') === cdpPort && !socketUrl.username && !socketUrl.password;
      });
      lastListAt = Date.now();
      listFailCount = 0;
      cdpState = 'ok';
      const ids = new Set(cachedPages.map(t => t.id));
      for (const [id, entry] of sockets) if (!ids.has(id)) retire(entry, id);
      return cachedPages;
    } catch {
      cdpState = 'unreachable';
      listFailCount++;
      if (listFailCount >= 2) {
        cachedPages = [];
        retireAll();
      }
      return [];
    }
  };

  const stop = async () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    await Promise.all([...sockets].map(async ([id, entry]) => {
      try { await evaluate(entry, `globalThis.__agyMonitorDeck?.owner===${owner}&&globalThis.__agyMonitorDeck.dispose()`, id); }
      finally { retire(entry, id); }
    }));
  };

  const tick = async () => {
    if (busy || stopped) return;
    busy = true;
    const pagesReport = [];
    const wantSampleArg = diagEnabled ? 'true' : 'false';
    try {
      for (const target of await listPages()) {
        if (stopped) break;
        if ((backoffUntil.get(target.id) || 0) > Date.now()) continue;
        try {
          const entry = sockets.get(target.id) || await connect(target);
          let st = await evaluate(entry, `globalThis.__agyMonitorDeck?.readState(${owner},${wantSampleArg})??null`, target.id);
          if (st === 'superseded') { await stop(); process.exit(0); return; }
          if (st?.owner !== owner || st.hash !== bundle.hash) {
            const installed = await evaluate(entry, bundle.code, target.id);
            if (installed === 'superseded') { await stop(); process.exit(0); return; }
            if (!installed || stopped) continue;
            entry.lastPayload = '';
            entry.lastRevision = '';
            st = await evaluate(entry, `globalThis.__agyMonitorDeck?.readState(${owner},${wantSampleArg})??null`, target.id);
          }
          if (!st || st.owner !== owner || !st.hasFooter) {
            pagesReport.push({ url: String(target.url || '').split('?')[0].slice(0, 120), st });
            continue;
          }
          if (Number.isFinite(st.matchedTurnFooters)) matchedTurnFooters = st.matchedTurnFooters;
          const requestedPath = String(st.path || '');
          const conversationId = requestedPath.match(/\/c\/([0-9a-f-]{36})(?:\/|$)/i)?.[1] || '';
          const data = await getPayload(conversationId, { exact: true, focused: !!st.focused });
          if (!data || stopped || (data.conversationId && data.conversationId !== conversationId)) {
            pagesReport.push({ url: String(target.url || '').split('?')[0].slice(0, 120), st });
            continue;
          }
          if (data.revision && entry.lastRevision === data.revision && entry.lastPath === st.path && st.hasData) {
            if (diagEnabled) pagesReport.push({ url: String(target.url || '').split('?')[0].slice(0, 120), st });
            continue;
          }
          const json = JSON.stringify(data);
          if (entry.lastPayload !== json || entry.lastPath !== st.path || !st.hasData) {
            const ok = await evaluate(entry, `globalThis.__agyMonitorDeck?.apply(${json},${JSON.stringify(st.path)},${owner})??false`, target.id);
            if (ok === 'superseded') { await stop(); process.exit(0); return; }
            if (!ok) {
              // The page may have changed while its telemetry was being collected.
              entry.lastPath = entry.lastRevision = entry.lastPayload = '';
              continue;
            }
            if (ok) {
              entry.lastPayload = data.revision ? '' : json;
              entry.lastRevision = data.revision;
              entry.lastPath = st.path;
              st = await evaluate(entry, `globalThis.__agyMonitorDeck?.readState(${owner},${wantSampleArg})??null`, target.id);
              if (Number.isFinite(st?.matchedTurnFooters)) matchedTurnFooters = st.matchedTurnFooters;
            }
          }
          pagesReport.push({ url: String(target.url || '').split('?')[0].slice(0, 120), st });
        } catch (err) {
          pagesReport.push({ url: String(target.url || '').split('?')[0].slice(0, 120), err: String(err?.message || err) });
          const entry = sockets.get(target.id);
          if (entry) retire(entry, target.id);
        }
      }
      writeDiag(pagesReport);
    } finally {
      busy = false;
    }
  };

  const timer = setInterval(tick, INTERVAL_MS);
  return {
    tick,
    stop,
    status: () => ({ cdpState, matchedTurnFooters }),
  };
}
