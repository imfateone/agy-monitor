import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const WATCHED_EXT_RE = /\.(mjs|js|json|html|css)$/;
const IGNORED_DIRS = new Set(['node_modules', 'backups', '__pycache__']);

function collectWatchedFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!IGNORED_DIRS.has(entry.name)) collectWatchedFiles(fullPath, out);
    } else if (entry.isFile() && WATCHED_EXT_RE.test(entry.name)) {
      out.push(fullPath);
    }
  }
  return out;
}

export function startSelfReloadWatcher(directory, onChanged, { pollMs = 1000, settleMs = 1500 } = {}) {
  const pluginDir = resolve(directory, '../..');
  const snapshot = () => {
    try {
      if (existsSync(join(pluginDir, '.update-in-progress'))) return null;
      const files = collectWatchedFiles(directory).sort();
      return JSON.stringify([
        ...files,
        join(pluginDir, 'plugin.json'),
      ].map(file => {
        const stat = statSync(file);
        return [file, stat.mtimeMs, stat.size];
      }));
    } catch {
      return null;
    }
  };
  let baseline = snapshot();
  let pending = null;
  let changedAt = 0;
  const timer = setInterval(() => {
    const current = snapshot();
    if (current === null || current === baseline) { pending = null; return; }
    if (baseline === null) { baseline = current; return; }
    if (current !== pending) { pending = current; changedAt = Date.now(); return; }
    if (Date.now() - changedAt < settleMs) return;
    clearInterval(timer);
    onChanged();
  }, pollMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
