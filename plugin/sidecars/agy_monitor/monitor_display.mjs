function formatShortTime(seconds, isEn) {
  const minutes = Math.floor(seconds / 60);
  const rest = String(seconds % 60).padStart(2, '0');
  if (minutes < 60) return minutes + ':' + rest;
  const hours = Math.floor(minutes / 60);
  const minuteText = String(minutes % 60).padStart(2, '0');
  return isEn ? hours + 'h ' + minuteText + 'm' : hours + ' 小时 ' + minuteText + ' 分';
}

export function cacheExpiryDisplay(data, nowMs = Date.now()) {
  const { prefs, cacheActivity: activity, session } = data || {};
  if (prefs?.cacheExpiryMode === 'off' || !(session?.model || session?.modelId)) return null;
  const isEn = prefs?.language === 'en';
  const sameModel = session.modelId && activity?.modelId
    ? session.modelId === activity.modelId
    : Boolean(session.model && activity?.model && modelKey(session.model) === modelKey(activity.model));
  if (!sameModel || !(activity.cachedTokens > 0)) {
    return {
      text: isEn ? 'No recorded cache hit' : '暂无缓存命中记录',
      title: isEn ? 'No cache read was recorded for the current model in this session.' : '当前模型在本会话中暂无缓存读取记录。',
    };
  }
  if (!Number.isFinite(activity.atMs) || activity.atMs <= 0) {
    return {
      text: isEn ? 'Cache hit time unavailable' : '命中时间未知',
      title: isEn ? 'A cache read was recorded without a linked step timestamp.' : '这次缓存读取有用量记录，关联步骤缺少时间。',
    };
  }

  const windowSeconds = { '5m': 300, '10m': 600, '30m': 1800, '1h': 3600 }[prefs?.cacheTtlPreset];
  const canSwitch = Number.isFinite(windowSeconds);
  const showWindow = canSwitch && prefs?.cacheExpiryMode !== 'elapsed';
  const elapsed = Math.max(0, (nowMs - activity.atMs) / 1000);
  const windowEnded = showWindow && elapsed >= windowSeconds;
  const hitTitle = isEn
    ? 'Time of the linked local step for the latest recorded cache read. The host does not report cache expiry.'
    : '按最近一次缓存读取的本地关联步骤计时。宿主未上报缓存到期时间。';
  let text;
  if (!showWindow) {
    const time = formatShortTime(Math.floor(elapsed), isEn);
    text = isEn ? 'Since cache hit ' + time : '距上次缓存命中 ' + time;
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
    title: showWindow
      ? hitTitle + (isEn ? ' Local reference: ' + windowSeconds / 60 + ' min.' : ' 本地参考窗口 ' + windowSeconds / 60 + ' 分钟。')
      : hitTitle,
  };
}

function modelKey(value) {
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
  return [formatShortTime, cacheExpiryDisplay, modelKey, matchQuotaGroup, parseQuotaBuckets, quotaResetDisplay, updateQuotaResetTimes]
    .map(fn => fn.toString()).join('\n');
}
