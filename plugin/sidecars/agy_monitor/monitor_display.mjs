export const CACHE_IDLE_BUCKETS = [60, 180, 300, 600, 1200, 1800, 3600, 86400];
export const CACHE_MIN_BUCKET_SAMPLES = 3;
export const CACHE_WARM_RATE = 0.7;
const CACHE_MIN_PROFILE_SAMPLES = 15;
const CACHE_BUCKET_LABELS = ['≤1m', '1–3m', '3–5m', '5–10m', '10–20m', '20–30m', '30–60m', '1–24h'];

export function cacheIdleBucketIndex(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return -1;
  return CACHE_IDLE_BUCKETS.findIndex(limit => seconds <= limit);
}

function formatShortTime(seconds, isEn) {
  const minutes = Math.floor(seconds / 60);
  const rest = String(seconds % 60).padStart(2, '0');
  if (minutes < 60) return minutes + ':' + rest;
  const hours = Math.floor(minutes / 60);
  const minuteText = String(minutes % 60).padStart(2, '0');
  return isEn ? hours + 'h ' + minuteText + 'm' : hours + ' 小时 ' + minuteText + ' 分';
}

function referenceCacheLevel(session, elapsed, isEn) {
  const model = [session.modelId, session.model].join(' ');
  if (/\bclaude\b/i.test(model)) {
    return {
      level: elapsed <= 300 ? 'warm' : 'cooling',
      note: isEn ? 'Claude API defaults to 5 min and also supports 1 h. AGY idle time is a local reference.'
        : 'Claude API 默认 5 分钟，也支持 1 小时。这里按本地闲置时间参考。',
    };
  }
  const gpt = model.match(/\bgpt[\s_-]*(\d+)(?:[._-](\d+))?\b/i);
  if (gpt && (+gpt[1] >= 6 || (+gpt[1] === 5 && +gpt[2] >= 6))) {
    return {
      level: elapsed <= 1800 ? 'warm' : 'cooling',
      note: isEn ? 'The OpenAI Responses API defaults to a 30 min minimum. AGY idle time is a local reference.'
        : 'OpenAI Responses API 默认最短 30 分钟。这里按本地闲置时间参考。',
    };
  }
  if (/\bgemini\b/i.test(model)) {
    return {
      level: elapsed <= 300 ? 'warm' : elapsed <= 600 ? 'cooling' : 'cold',
      note: isEn ? 'Gemini implicit cache. The 5 and 10 min idle ranges are local color references.'
        : 'Gemini 隐式缓存。闲置 5 分钟和 10 分钟是本地标色参考。',
    };
  }
  return { level: 'unknown', note: isEn ? 'No cache timing reference for this model yet.' : '此模型暂无缓存时长参考。' };
}

function observedCacheLevel(session, profile, elapsed, isEn) {
  const fallback = referenceCacheLevel(session, elapsed, isEn);
  const samples = profile?.totalSamples || 0;
  if (samples < CACHE_MIN_PROFILE_SAMPLES || !Array.isArray(profile?.buckets)) {
    const progress = samples + '/' + CACHE_MIN_PROFILE_SAMPLES;
    return {
      level: fallback.level,
      note: (isEn ? 'Collecting local samples ' + progress + '. ' : '正在积累本机样本 ' + progress + '。') + fallback.note,
    };
  }
  const summary = CACHE_BUCKET_LABELS.flatMap((label, index) => {
    const [hits = 0, count = 0] = profile.buckets[index] || [];
    return count ? [label + ' ' + Math.round(100 * hits / count) + '% (' + hits + '/' + count + ')'] : [];
  }).join(' · ');
  const observed = isEn ? 'Local prefix reuse ' + summary + '.' : '本机实测大段前缀复用 ' + summary + '。';
  const [hits = 0, count = 0] = profile.buckets[cacheIdleBucketIndex(elapsed)] || [];
  if (count >= CACHE_MIN_BUCKET_SAMPLES) {
    const rate = hits / count;
    return { level: rate >= CACHE_WARM_RATE ? 'warm' : rate >= 0.3 ? 'cooling' : 'cold', note: observed };
  }
  const window = profile.safeWindowSec;
  if (window > 0) {
    const level = elapsed <= window ? 'warm' : 'cooling';
    return {
      level,
      note: observed + (isEn ? ' Sparse samples at this interval. Frequent reuse was observed through ' + window / 60 + ' min.'
        : ' 当前间隔样本不足。本机连续较常命中区间至 ' + window / 60 + ' 分钟。'),
    };
  }
  return { level: fallback.level, note: observed + (isEn ? ' Sparse samples at this interval. ' : ' 当前间隔样本不足。') + fallback.note };
}

export function cacheExpiryDisplay(data, nowMs = Date.now()) {
  const { prefs, cacheActivity: activity, session } = data || {};
  if (prefs?.cacheExpiryMode === 'off' || !(session?.model || session?.modelId)) return null;
  const isEn = prefs?.language === 'en';
  const idleTitle = isEn ? 'Idle time is based on local call timing. Host expiry is unavailable.'
    : '闲置时间取本地调用结束记录或估算。宿主未上报到期时间。';
  const idle = { level: 'unknown', canSwitch: false, windowEnded: false, ticking: false };
  const sameModel = session.modelId && activity?.modelId
    ? session.modelId === activity.modelId
    : Boolean(session.model && activity?.model && modelKey(session.model) === modelKey(activity.model));
  const status = sameModel ? activity.status || (activity.cachedTokens > 0 ? 'hit' : 'unknown') : 'unknown';
  if (status === 'compacted') {
    return {
      ...idle,
      text: isEn ? 'Cache unverified after compaction' : '压缩后待验证',
      title: isEn ? 'The conversation was compacted. Waiting for a call with cache usage on the new context.'
        : '会话已压缩，等待新上下文的缓存用量记录。',
    };
  }
  const hasTime = Number.isFinite(activity?.atMs) && activity.atMs > 0;
  const elapsed = hasTime ? Math.max(0, (nowMs - activity.atMs) / 1000) : 0;
  const time = formatShortTime(Math.floor(elapsed), isEn);
  if (status === 'miss') {
    const prior = activity.hadHit || activity.lastHitAtMs > 0;
    const lastHit = activity.lastHitAtMs > 0 ? new Date(activity.lastHitAtMs).toLocaleString(isEn ? 'en-US' : 'zh-CN') : '';
    const title = isEn
      ? 'The latest call reported no cached input. ' + (lastHit ? 'Previous recorded hit ' + lastHit + '. ' : '') + idleTitle
      : '最近一次调用未报告缓存读取。' + (lastHit ? '之前记录的命中 ' + lastHit + '。' : '') + idleTitle;
    const label = prior ? (isEn ? 'Last call missed' : '上次未命中') : (isEn ? 'No recorded cache hit' : '暂无缓存命中记录');
    return { ...idle, text: label + (hasTime ? (isEn ? ' · Idle ' : ' · 闲置 ') + time : ''), title, level: 'miss', ticking: hasTime };
  }
  if (status !== 'hit') {
    return {
      ...idle,
      text: isEn ? 'Cache usage unavailable' : '暂无缓存用量记录',
      title: isEn ? 'No usage was reported for the latest call of this model.' : '当前模型最近一次调用暂无缓存用量记录。',
    };
  }
  if (!hasTime) {
    return {
      ...idle,
      text: isEn ? 'Cache hit time unavailable' : '命中时间未知',
      title: isEn ? 'A cache read was recorded without a linked step timestamp.' : '这次缓存读取有用量记录，关联步骤缺少时间。',
    };
  }

  const windowSeconds = { '5m': 300, '10m': 600, '30m': 1800, '1h': 3600 }[prefs?.cacheTtlPreset];
  const canSwitch = Number.isFinite(windowSeconds);
  const showWindow = canSwitch && prefs?.cacheExpiryMode !== 'elapsed';
  const windowEnded = showWindow && elapsed >= windowSeconds;
  const reference = canSwitch
    ? { level: elapsed >= windowSeconds ? 'cold' : 'warm', note: isEn ? 'Local reference ' + windowSeconds / 60 + ' min.' : '本地参考窗口 ' + windowSeconds / 60 + ' 分钟。' }
    : observedCacheLevel(session, data.cacheProfile, elapsed, isEn);
  let text;
  if (!showWindow) {
    text = isEn ? 'Cache hit · Idle ' + time : '上次命中 · 闲置 ' + time;
  } else if (windowEnded) {
    text = isEn ? 'Cache reference window ended' : '缓存参考窗口已结束';
  } else {
    const time = formatShortTime(Math.ceil(windowSeconds - elapsed), isEn);
    text = isEn ? 'Cache reference ' + time : '缓存参考剩余 ' + time;
  }
  return {
    text,
    canSwitch,
    windowEnded,
    ticking: !windowEnded,
    level: reference.level,
    title: idleTitle + ' ' + reference.note,
  };
}

export function modelKey(value) {
  return String(value || '').toLowerCase()
    .replace(/\((?:xhigh|high|medium|low|minimal|max|ultra|thinking|fast)\)/g, '')
    .replace(/\b(?:tiered|xhigh|high|medium|low|minimal|ultra|thinking)\b/g, '')
    .replace(/[^a-z0-9]+/g, ' ').trim();
}

export function matchQuotaGroup(groups, session) {
  const keys = [modelKey(session?.model), modelKey(session?.modelId)].filter(Boolean);
  if (!keys.length || !Array.isArray(groups)) return null;
  let best = null;
  let bestScore = 0;
  for (const group of groups) {
    if (!group) continue;
    const descriptionModels = String(group.description || '').match(/(?:models within this group|models|组内模型)\s*[:：]\s*([^\n]+)/i)?.[1];
    const models = Array.isArray(group.models) ? group.models : [];
    const members = [...models, ...(descriptionModels?.split(/[,、，;]/) || [])]
      .map(modelKey).filter(Boolean);
    let score = 0;
    if (members.some(member => keys.some(key => key === member))) score = 3;
    else if (members.some(member => member.includes(' ') && keys.some(key => key.startsWith(member + ' ')))) score = 2;
    else if (!members.length) {
      const name = modelKey(group.displayName || group.label);
      const bucketIds = (group.buckets || []).map(bucket => String(bucket?.bucketId || '')).join(' ').toLowerCase();
      const specialized = name.match(/\b(argon|hydrogen|flash|carbon|neon)\b/)?.[1]
        || bucketIds.match(/\b(argon|hydrogen|flash|carbon|neon)\b/)?.[1];
      if (specialized) {
        if (keys.some(key => key.split(' ').includes(specialized))) score = 2;
      } else if (keys.some(key => key.startsWith('gemini ') && (/\bgemini\b/.test(name) || /\bgemini\b/.test(bucketIds)))
          || keys.some(key => ((key.startsWith('claude ') && /\bclaude\b/.test(name))
            || (key.startsWith('gpt ') && /\bgpt\b/.test(name))
            || (/^(claude|gpt) /.test(key) && /\b3p-/.test(bucketIds))))) score = 1;
    }
    if (score > bestScore) {
      best = group;
      bestScore = score;
    } else if (score > 0 && score === bestScore) {
      best = null;
    }
  }
  return best;
}

export function parseQuotaBuckets(rawBuckets, isEn) {
  const buckets = [];
  for (const bucket of Array.isArray(rawBuckets) ? rawBuckets : []) {
    if (!bucket || typeof bucket !== 'object') continue;
    const resetAtMs = Date.parse(bucket.resetTime);
    const raw = bucket.remainingFraction;
    if (raw == null && !Number.isFinite(resetAtMs)) continue;
    const fraction = raw == null ? 0 : Number(raw);
    if (!Number.isFinite(fraction) || raw === '') continue;
    const pct = Math.round(Math.min(1, Math.max(0, fraction)) * 1000) / 10;
    const hint = [bucket.window, bucket.bucketId, bucket.displayName].join(' ').toLowerCase();
    let rank = 3;
    let label = bucket.displayName || bucket.window || (isEn ? 'Quota' : '额度');
    if (/\b(?:5h|five.hour|5.hour)\b/.test(hint)) {
      rank = 0;
      label = '5h';
    } else if (/\bweek(?:ly)?\b/.test(hint)) {
      rank = 1;
      label = isEn ? 'Wk' : '周';
    } else if (/\b(?:day|daily)\b/.test(hint)) {
      rank = 2;
      label = isEn ? 'Day' : '日';
    }
    buckets.push({ label, rank, pct, resetAtMs });
  }
  return buckets.sort((a, b) => a.rank - b.rank);
}

export function quotaStatusText(data, isEn) {
  if (data?.quotaStatus === 'unavailable') {
    return isEn ? 'Model quota is unavailable.' : '暂时无法读取模型配额。';
  }
  if (data?.quotaStatus !== 'stale') return '';
  const at = data.quotaLastSuccessAtMs;
  const label = isEn ? 'Quota may be out of date.' : '配额数据可能已过期。';
  if (!Number.isFinite(at)) return label;
  const time = new Date(at).toLocaleTimeString(isEn ? 'en-US' : 'zh-CN');
  return label + (isEn ? ' Last updated: ' : '上次更新：') + time;
}

export function quotaResetDisplay(resetAtMs, isEn, nowMs = Date.now()) {
  if (!Number.isFinite(resetAtMs)) return '';
  const minutes = Math.ceil((resetAtMs - nowMs) / 60000);
  if (minutes <= 0) return isEn ? 'Reset due' : '等待重置';
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days) return isEn ? days + 'd ' + hours + 'h to reset' : days + ' 天 ' + hours + ' 小时后重置';
  if (hours) return isEn ? hours + 'h ' + (minutes % 60) + 'm to reset' : hours + ' 小时 ' + (minutes % 60) + ' 分后重置';
  return isEn ? minutes + 'm to reset' : minutes + ' 分后重置';
}

function updateQuotaResetTimes(root, isEn) {
  const now = Date.now();
  for (const el of root.querySelectorAll('[data-quota-reset]')) {
    const text = quotaResetDisplay(Number(el.getAttribute('data-quota-reset')), isEn, now);
    if (el.textContent !== text) el.textContent = text;
  }
}

export function getMonitorDisplayScript() {
  return [
    'const CACHE_IDLE_BUCKETS = ' + JSON.stringify(CACHE_IDLE_BUCKETS) + ';',
    'const CACHE_MIN_BUCKET_SAMPLES = ' + CACHE_MIN_BUCKET_SAMPLES + ';',
    'const CACHE_WARM_RATE = ' + CACHE_WARM_RATE + ';',
    'const CACHE_MIN_PROFILE_SAMPLES = ' + CACHE_MIN_PROFILE_SAMPLES + ';',
    'const CACHE_BUCKET_LABELS = ' + JSON.stringify(CACHE_BUCKET_LABELS) + ';',
    ...[cacheIdleBucketIndex, formatShortTime, referenceCacheLevel, observedCacheLevel, cacheExpiryDisplay, modelKey, matchQuotaGroup, parseQuotaBuckets, quotaStatusText, quotaResetDisplay, updateQuotaResetTimes].map(fn => fn.toString()),
  ].join('\n');
}
