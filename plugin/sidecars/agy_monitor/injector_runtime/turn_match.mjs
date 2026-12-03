export function parseRelativeAgeMs(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  if (/(刚刚|刚才|just now)/i.test(s)) return 30_000;
  if (/(昨天|yesterday)/i.test(s)) return 86_400_000;
  const m = s.match(/(\d+)\s*(秒钟前|秒前|分钟前|分前|小时前|时前|天前|s(?:ec)?\s*ago|m(?:in)?\s*ago|h(?:r|our)?\s*ago|d(?:ay)?s?\s*ago)/i);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2].toLowerCase();
  if (unit.startsWith('秒') || unit.startsWith('s')) return n * 1000;
  if (unit.startsWith('分') || unit.startsWith('m')) return n * 60_000;
  if (unit.startsWith('小') || unit.startsWith('时') || unit.startsWith('h')) return n * 3_600_000;
  if (unit.startsWith('天') || unit.startsWith('d')) return n * 86_400_000;
  return null;
}

export function matchTurnBarsToCompleted(entries, completed, nowMs = Date.now()) {
  if (!entries?.length || !completed?.length) return [];
  let endIdx = completed.length - 1;
  const lastBar = entries[entries.length - 1];
  const lastTurn = completed[endIdx];
  if (lastBar?.barAgeMs != null && lastTurn?.endedAtMs) {
    const defaultErr = Math.abs(Math.max(0, nowMs - lastTurn.endedAtMs) - lastBar.barAgeMs);
    const tol = Math.max(120_000, lastBar.barAgeMs * 0.45);
    if (defaultErr > tol) {
      let kMin = entries.length - 1;
      let kMax = completed.length - 1;
      if (completed.length > 256 && completed[0]?.endedAtMs && lastTurn?.endedAtMs) {
        const targetEnd = nowMs - lastBar.barAgeMs;
        let lo = 0;
        let hi = completed.length - 1;
        let est = completed.length - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          const em = completed[mid]?.endedAtMs || 0;
          if (em <= targetEnd) { est = mid; lo = mid + 1; }
          else hi = mid - 1;
        }
        kMin = Math.max(kMin, est - 64);
        kMax = Math.min(kMax, est + 64);
      }
      const sampleIdxs = [];
      if (entries.length <= 16) {
        for (let i = 0; i < entries.length; i++) sampleIdxs.push(i);
      } else {
        const step = (entries.length - 1) / 15;
        let prev = -1;
        for (let s = 0; s < 16; s++) {
          const idx = Math.round(s * step);
          if (idx !== prev) { sampleIdxs.push(idx); prev = idx; }
        }
      }
      let bestK = endIdx;
      let bestAvgErr = Infinity;
      let bestLastErr = defaultErr;
      for (let k = kMax; k >= kMin; k--) {
        let sumErr = 0;
        let checked = 0;
        let lastErr = Infinity;
        for (let j = 0; j < sampleIdxs.length; j++) {
          const i = sampleIdxs[j];
          const bar = entries[entries.length - 1 - i];
          const turn = completed[k - i];
          if (bar?.barAgeMs != null && turn?.endedAtMs) {
            const err = Math.abs(Math.max(0, nowMs - turn.endedAtMs) - bar.barAgeMs);
            if (i === 0) lastErr = err;
            sumErr += err;
            checked++;
          }
        }
        if (checked === 0) continue;
        const avgErr = sumErr / checked;
        if (avgErr < bestAvgErr) {
          bestAvgErr = avgErr;
          bestK = k;
          bestLastErr = lastErr;
        }
      }
      if (bestK !== endIdx && bestLastErr < defaultErr * 0.5 && bestLastErr <= Math.max(300_000, lastBar.barAgeMs * 0.6)) {
        endIdx = bestK;
      }
    }
  }
  const pairs = [];
  const count = Math.min(entries.length, endIdx + 1);
  for (let i = 0; i < count; i++) {
    pairs.push({
      entry: entries[entries.length - 1 - i],
      turn: completed[endIdx - i],
    });
  }
  return pairs;
}
