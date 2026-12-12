import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const DEFAULT_SETTINGS = Object.freeze({
  language: 'zh-CN',
  enableFooterBar: true,
  enableTurnPills: true,
  showQuotaInFooter: true,
  showQuotaInSidebar: true,
  showCodexQuotaInSidebar: true,
  cacheExpiryMode: 'remaining',
  cacheTtlPreset: 'auto',
  showCostEstimate: true,
});

const CHOICES = {
  language: ['zh-CN', 'en'],
  enableFooterBar: [true, false],
  enableTurnPills: [true, false],
  showQuotaInFooter: [true, false],
  showQuotaInSidebar: [true, false],
  showCodexQuotaInSidebar: [true, false],
  cacheExpiryMode: ['remaining', 'elapsed', 'off'],
  cacheTtlPreset: ['auto', '5m', '10m', '30m', '1h'],
  showCostEstimate: [true, false],
};

export function normalizeSettings(raw = {}) {
  const next = { ...DEFAULT_SETTINGS };
  for (const [key, allowed] of Object.entries(CHOICES)) {
    if (allowed.includes(raw?.[key])) next[key] = raw[key];
  }
  return next;
}

function validateSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Settings must be an object');
  }
  for (const [key, allowed] of Object.entries(CHOICES)) {
    if (Object.hasOwn(value, key) && !allowed.includes(value[key])) {
      throw new TypeError('Invalid setting: ' + key);
    }
  }
}

export function createSettingsStore(filePath = join(homedir(), '.gemini', 'config', 'agy-monitor', 'settings.json')) {
  let cached = { ...DEFAULT_SETTINGS };
  let lastStamp = '';
  let hasValidSettings = false;

  function load() {
    const st = statSync(filePath);
    const stamp = `${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
    if (stamp !== lastStamp) {
      const raw = JSON.parse(readFileSync(filePath, 'utf8'));
      validateSettings(raw);
      cached = normalizeSettings(raw);
      hasValidSettings = true;
      lastStamp = stamp;
    }
  }

  function read() {
    try {
      load();
    } catch (error) {
      // A transient read failure must not re-enable a feature the user disabled.
      lastStamp = '';
      if (!hasValidSettings && error.code !== 'ENOENT') {
        return { ...DEFAULT_SETTINGS, showCodexQuotaInSidebar: false };
      }
    }
    return { ...cached };
  }

  function update(patch) {
    validateSettings(patch);
    try {
      load();
    } catch (error) {
      // Never overwrite unreadable or corrupt preferences with guessed defaults.
      if (error.code !== 'ENOENT') throw error;
    }
    const next = normalizeSettings({ ...cached, ...patch });
    mkdirSync(dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, filePath);
    } catch (error) {
      try { unlinkSync(tmp); } catch {}
      throw error;
    }
    cached = next;
    hasValidSettings = true;
    lastStamp = '';
    return { ...cached };
  }

  return { read, update };
}
