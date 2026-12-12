import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const REFRESH_MS = 60_000;
const MAX_STALE_MS = 5 * REFRESH_MS;
const CLIENT_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../../plugin.json', import.meta.url), 'utf8'))?.version || '1.1.0';
  } catch {
    return '1.1.0';
  }
})();
let desktopCli = '';

// Codex uses its own stored login. Do not forward host session credentials,
// API keys, or unrelated environment variables to the CLI and helper processes.
const CLI_ENV = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'COMSPEC', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR',
  'HOME', 'HOMEDRIVE', 'HOMEPATH', 'USER', 'USERNAME', 'USERPROFILE', 'LOGNAME', 'APPDATA',
  'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432',
  'CODEX_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
]);

export function codexChildEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => CLI_ENV.has(name.toUpperCase())));
}

export function requestCodexRateLimits(command, args, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { signal, env: codexChildEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const lines = createInterface({ input: child.stdout });
    let result;
    let failed = false;
    const fail = error => {
      if (failed) return;
      failed = true;
      lines.close();
      child.stdin.destroy();
      if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
      reject(error);
    };

    child.on('error', fail);
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    child.once('close', () => {
      if (result) resolve(result);
      else fail(new Error('Codex App Server exited before returning rate limits'));
    });

    const send = message => child.stdin.write(JSON.stringify(message) + '\n');
    lines.on('line', line => {
      let response;
      try { response = JSON.parse(line); } catch { return; }
      if (response?.id !== 1 && response?.id !== 2) return;
      if (response.error || !response.result) {
        fail(new Error('Codex App Server could not read rate limits'));
      } else if (response.id === 1) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'account/rateLimits/read' });
      } else {
        result = response.result;
        lines.close();
        child.stdin.end();
      }
    });
    child.once('spawn', () => send({
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'agy_monitor', title: 'AGY Monitor', version: CLIENT_VERSION } },
    }));
  });
}

async function findDesktopCli(signal) {
  try {
    const { stdout } = await execFileAsync('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      '(Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation',
    ], { env: codexChildEnv(), windowsHide: true, timeout: 4000, signal });
    const location = stdout.trim();
    const path = location && join(location, 'app', 'resources', 'codex.exe');
    return path && existsSync(path) ? path : '';
  } catch {
    return '';
  }
}

export async function readCodexRateLimits(signal) {
  const timeout = AbortSignal.timeout(12_000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    return await requestCodexRateLimits('codex', ['app-server'], deadline);
  } catch (error) {
    deadline.throwIfAborted();
    if (process.platform !== 'win32' || !['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) throw error;
  }

  // Antigravity may have been started without the Codex desktop CLI on its PATH.
  if (!desktopCli || !existsSync(desktopCli)) desktopCli = await findDesktopCli(deadline);
  deadline.throwIfAborted();
  if (desktopCli) return requestCodexRateLimits(desktopCli, ['app-server'], deadline);
  return requestCodexRateLimits('cmd.exe', ['/d', '/c', 'codex.cmd', 'app-server'], deadline);
}

function normalizeWindow(record, slot) {
  if (!Number.isFinite(record?.usedPercent)) return null;
  const minutes = record.windowDurationMins;
  let window = slot;
  if (minutes === 300) window = '5h';
  else if (minutes === 10080) window = 'weekly';
  else if (minutes === 1440) window = 'daily';
  else if (Number.isFinite(minutes) && minutes > 0) window = minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
  const resetDate = new Date(Number.isFinite(record.resetsAt) && record.resetsAt > 0 ? record.resetsAt * 1000 : NaN);
  return {
    window,
    remainingFraction: (100 - Math.max(0, Math.min(100, record.usedPercent))) / 100,
    resetTime: Number.isFinite(resetDate.getTime()) ? resetDate.toISOString() : null,
  };
}

export function normalizeCodexRateLimits(result) {
  const main = result?.rateLimits;
  const mainId = main?.limitId || 'codex';
  const byId = new Map(Object.entries(result?.rateLimitsByLimitId ?? {}));
  const groups = [];
  for (const id of new Set([mainId, ...byId.keys()])) {
    const quota = byId.get(id) ?? (id === mainId ? main : null);
    const buckets = ['primary', 'secondary'].map(slot => normalizeWindow(quota?.[slot], slot)).filter(Boolean);
    if (!buckets.length) continue;
    const name = typeof quota.limitName === 'string' ? quota.limitName.trim() : '';
    groups.push({ displayName: name || (id === 'codex' ? 'Codex' : id), buckets });
  }
  return groups;
}

export function createCodexQuotaMonitor({ read = readCodexRateLimits, now = Date.now } = {}) {
  const controller = new AbortController();
  let snapshot = { status: 'loading', groups: [] };
  let snapshotKey = JSON.stringify(snapshot);
  let validAt = -Infinity;
  let nextAt = -Infinity;
  let inFlight;

  function publish(next) {
    const key = JSON.stringify(next);
    if (key !== snapshotKey) {
      snapshot = next;
      snapshotKey = key;
    }
  }

  function peek() {
    const current = now();
    if (!inFlight && !controller.signal.aborted && current >= nextAt) {
      if (snapshot.groups.length && current - validAt >= MAX_STALE_MS) publish({ status: 'loading', groups: [] });
      inFlight = Promise.resolve().then(async () => {
        try {
          const groups = normalizeCodexRateLimits(await read(controller.signal));
          if (groups.length) validAt = now();
          publish({ status: groups.length ? 'ready' : 'unavailable', groups });
        } catch {
          const stale = snapshot.groups.length > 0 && now() - validAt < MAX_STALE_MS;
          publish(stale ? { status: 'stale', groups: snapshot.groups } : { status: 'unavailable', groups: [] });
        } finally {
          nextAt = now() + REFRESH_MS;
          inFlight = null;
        }
      });
    }
    return snapshot;
  }

  async function close() {
    controller.abort();
    await inFlight;
  }

  return { peek, close };
}
