function uParseYmd(ymd) {
  const p = String(ymd || '').split('-').map(Number);
  return new Date(p[0] || 2026, (p[1] || 1) - 1, p[2] || 1);
}
function uFmtYmd(dt) {
  return dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
}
function uAddDays(ymd, delta) {
  const dt = uParseYmd(ymd);
  dt.setDate(dt.getDate() + delta);
  return uFmtYmd(dt);
}
function uWeekdayMon0(ymd) {
  const g = uParseYmd(ymd).getDay();
  return g === 0 ? 6 : g - 1;
}
function uFmtUsd(v) {
  return '$' + (Number(v) || 0).toFixed(2);
}
function uEmptyAgg(key, label) {
  return { key, label, uncached: 0, cached: 0, thinking: 0, reply: 0, output: 0, thinkingTrackedOutput: 0, total: 0, reqs: 0, modelSec: 0, ttftSum: 0, ttftCount: 0, timedOutput: 0, timedModelSec: 0, byModel: {}, activeDays: 0 };
}
function uAddModelStats(target, modelName, st) {
  let cur = target[modelName];
  if (!cur) {
    cur = { uncached: 0, cached: 0, thinking: 0, reply: 0, output: 0, thinkingTrackedOutput: 0, total: 0, reqs: 0, modelSec: 0, ttftSum: 0, ttftCount: 0, timedOutput: 0, timedModelSec: 0 };
    target[modelName] = cur;
  }
  const outVal = st.output || 0;
  cur.uncached += st.uncached || 0;
  cur.cached += st.cached || 0;
  cur.thinking += st.thinking || 0;
  cur.reply += st.reply || 0;
  cur.output += outVal;
  cur.thinkingTrackedOutput += st.thinkingTrackedOutput !== undefined ? (st.thinkingTrackedOutput || 0) : outVal;
  cur.total += st.total || 0;
  cur.reqs += st.reqs || 0;
  cur.modelSec += st.modelSec || 0;
  cur.ttftSum += st.ttftSum || 0;
  cur.ttftCount += st.ttftCount || 0;
  cur.timedOutput += st.timedOutput || 0;
  cur.timedModelSec += st.timedModelSec || 0;
}
function uMergeInto(agg, bucket) {
  if (!bucket) return;
  if ((bucket.activeDays || 0) > 0) agg.activeDays += bucket.activeDays;
  else if ((bucket.total || 0) > 0) agg.activeDays += 1;
  const outVal = bucket.output || 0;
  agg.uncached += bucket.uncached || 0;
  agg.cached += bucket.cached || 0;
  agg.thinking += bucket.thinking || 0;
  agg.reply += bucket.reply || 0;
  agg.output += outVal;
  agg.thinkingTrackedOutput += bucket.thinkingTrackedOutput !== undefined ? (bucket.thinkingTrackedOutput || 0) : outVal;
  agg.total += bucket.total || 0;
  agg.reqs += bucket.reqs || 0;
  agg.modelSec += bucket.modelSec || 0;
  agg.ttftSum += bucket.ttftSum || 0;
  agg.ttftCount += bucket.ttftCount || 0;
  agg.timedOutput += bucket.timedOutput || 0;
  agg.timedModelSec += bucket.timedModelSec || 0;
  for (const [m, st] of Object.entries(bucket.byModel || {})) uAddModelStats(agg.byModel, m, st);
}
function uCalcCosts(byModel) {
  let actual = 0, saved = 0;
  for (const [m, st] of Object.entries(byModel || {})) {
    const c = estimateModelCost(m, st.uncached, st.cached, st.output);
    actual += c.actualUsd;
    saved += c.savedUsd;
  }
  return { actualUsd: actual, savedUsd: saved };
}
function uHeatLvl(val, maxVal) {
  if (!val || val <= 0 || maxVal <= 0) return 0;
  const r = Math.sqrt(Math.min(1, val / maxVal));
  if (r < 0.2) return 1;
  if (r < 0.4) return 2;
  if (r < 0.6) return 3;
  if (r < 0.8) return 4;
  return 5;
}
function renderUsageBarSvg(buckets, modelColors, L, opts) {
  const w = 330, h = opts.height || 156, pT = 16, pB = 20, pL = 36, pR = 6;
  const plotW = w - pL - pR, plotH = h - pT - pB;
  const maxVal = Math.max(1, ...buckets.map(b => b.total || 0));
  const mag = Math.pow(10, Math.floor(Math.log10(maxVal)));
  const niceMax = Math.ceil(maxVal / mag) * mag;
  const slot = plotW / Math.max(1, buckets.length);
  const barW = Math.max(4, Math.min(26, slot * 0.64));
  const grid = [0, 0.5, 1].map(f => {
    const y = pT + plotH * (1 - f);
    return '<line x1="' + pL + '" y1="' + y.toFixed(1) + '" x2="' + (w - pR) + '" y2="' + y.toFixed(1) + '" stroke="var(--border, rgba(128,128,128,0.2))" stroke-dasharray="' + (f ? '3 3' : '') + '" />'
      + '<text x="' + (pL - 4) + '" y="' + (y + 3.5).toFixed(1) + '" text-anchor="end" fill="var(--muted-foreground, #71717a)" font-size="10.5">' + (f ? fmtCompact(niceMax * f) : '0') + '</text>';
  }).join('');
  const typeSeries = [
    ['cached', L.uTypeCached, TOKEN_TYPE_COLORS.cached],
    ['uncached', L.uTypeUncached, TOKEN_TYPE_COLORS.uncached],
    ['thinking', L.uTypeThinking, TOKEN_TYPE_COLORS.thinking],
    ['reply', L.uTypeReply, TOKEN_TYPE_COLORS.reply],
  ];
  const modelOrder = Object.keys(modelColors);
  const bars = buckets.map((b, idx) => {
    const cx = pL + slot * idx + slot / 2;
    const x = cx - barW / 2;
    let yc = pT + plotH;
    const segs = usageStackBy === 'model'
      ? modelOrder.filter(m => (b.byModel[m]?.total || 0) > 0).map(m => ({ v: b.byModel[m].total, c: modelColors[m] }))
      : typeSeries.filter(t => (b[t[0]] || 0) > 0).map(t => ({ v: b[t[0]], c: t[2] }));
    const rects = segs.map((s, si) => {
      const bh = Math.max(1.5, (s.v / niceMax) * plotH);
      yc -= bh;
      const rx = si === segs.length - 1 ? Math.min(2.5, barW / 3) : 0;
      return '<rect x="' + x.toFixed(1) + '" y="' + yc.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + bh.toFixed(1) + '" rx="' + rx + '" fill="' + s.c + '" />';
    }).join('');
    const isSel = (opts.dayClick && usageSelDay && b.key === usageSelDay) || (opts.hourClick && usageSelHour >= 0 && Number(b.key) === usageSelHour);
    const topTxt = opts.showTop && b.total > 0
      ? '<text x="' + cx.toFixed(1) + '" y="' + Math.max(10, yc - 3).toFixed(1) + '" text-anchor="middle" fill="var(--muted-foreground, #71717a)" font-size="10">' + fmtCompact(b.total) + '</text>'
      : '';
    const showTick = opts.xStep ? (idx % opts.xStep === 0 || idx === buckets.length - 1) : true;
    const tick = showTick
      ? '<text x="' + cx.toFixed(1) + '" y="' + (h - 5) + '" text-anchor="middle" fill="' + (isSel ? '#3b82f6' : 'var(--muted-foreground, #71717a)') + '" font-weight="' + (isSel ? '700' : '400') + '" font-size="10.5">' + esc(b.label) + '</text>'
      : '';
    const selBox = isSel ? '<rect x="' + (x - 1.5).toFixed(1) + '" y="' + pT + '" width="' + (barW + 3).toFixed(1) + '" height="' + plotH + '" rx="3" fill="none" stroke="#3b82f6" stroke-width="1.4" />' : '';
    const attr = opts.dayClick ? ' data-uday="' + esc(b.key) + '"' : opts.hourClick ? ' data-uhour="' + esc(b.key) + '"' : '';
    return '<g class="u-bar-hit"' + attr + ' data-utip="' + esc(b.tipKey) + '"><rect x="' + (pL + slot * idx).toFixed(1) + '" y="' + pT + '" width="' + slot.toFixed(1) + '" height="' + (plotH + 16) + '" fill="transparent" />' + rects + selBox + topTxt + tick + '</g>';
  }).join('');
  return '<svg viewBox="0 0 ' + w + ' ' + h + '" style="width:100%;height:auto;display:block;overflow:visible">' + grid + bars + '</svg>';
}

function hideUsageTip() {
  const el = document.getElementById('u-tip');
  if (el) el.hidden = true;
  activeUsageTipKey = '';
}

function showUsageTip(tipKey, cx, cy) {
  const el = document.getElementById('u-tip');
  const b = usageTipMap.get(tipKey);
  if (!el || !b) return;
  if (tipKey !== activeUsageTipKey || el.hidden) {
    const prefs = currentPrefs || {};
    const isEn = prefs.language === 'en';
    const L = I18N[isEn ? 'en' : 'zh-CN'];
    const pin = (b.uncached || 0) + (b.cached || 0);
    const hit = pin > 0 ? (b.cached / pin) * 100 : null;
    const showCost = prefs.showCostEstimate !== false;
    const costs = uCalcCosts(b.byModel);
    const colors = assignModelColors(Object.entries(b.byModel || {}).map(([name, st]) => ({ name, total: st.total })));
    const rows = Object.entries(b.byModel || {}).filter(([, st]) => st.total > 0).sort((a, c) => c[1].total - a[1].total).slice(0, 6)
      .map(([name, st]) => '<div class="row" style="font-size:11px"><span class="row-k"><span class="dot" style="background:' + (colors[name] || '#3b82f6') + '"></span><span style="overflow:hidden;text-overflow:ellipsis;max-width:130px">' + esc(name) + '</span></span><span class="row-v">' + fmtCompact(st.total) + '</span></div>').join('');
    const bTracked = b.thinkingTrackedOutput !== undefined ? b.thinkingTrackedOutput : (b.output || 0);
    const bUnsplit = (b.output || 0) > 0 && bTracked === 0 && (b.thinking || 0) === 0;
    const tipThinkVal = bUnsplit ? ('— / ' + fmtCompact(b.reply) + ' (' + L.uUnsplitShort + ')') : (fmtCompact(b.thinking) + ' / ' + fmtCompact(b.reply));
    el.innerHTML = '<div style="font-weight:600;display:flex;justify-content:space-between;gap:8px;padding-bottom:5px;margin-bottom:5px;border-bottom:1px solid var(--border, rgba(128,128,128,0.2))"><span>' + esc(b.tipTitle || b.label) + '</span><span>' + fmtCompact(b.total) + ' tok</span></div>'
      + (b.total <= 0 ? '<div style="color:var(--muted-foreground, #71717a)">' + L.uEmpty + '</div>'
        : '<div class="rows" style="gap:4px">'
          + '<div class="row"><span class="row-k">' + L.cacheHit + '</span><span class="row-v">' + fmtPct(hit, 1) + '</span></div>'
          + '<div class="row"><span class="row-k">' + L.uThinkReply + '</span><span class="row-v">' + esc(tipThinkVal) + '</span></div>'
          + (showCost ? '<div class="row"><span class="row-k">' + L.uCostLabel + '</span><span class="row-v">' + uFmtUsd(costs.actualUsd) + '</span></div>' : '')
          + (rows ? '<div class="divider"></div>' + rows : '')
          + '</div>');
    el.hidden = false;
    const r = el.getBoundingClientRect();
    usageTipW = r.width;
    usageTipH = r.height;
    activeUsageTipKey = tipKey;
  }
  const left = Math.max(6, Math.min(window.innerWidth - usageTipW - 6, cx + 10));
  const top = Math.max(6, Math.min(window.innerHeight - usageTipH - 6, cy - usageTipH - 10));
  el.style.left = left + 'px';
  el.style.top = top + 'px';
}

function renderUsage(force = false) {
  const container = document.getElementById('view-usage');
  if (!container) return;
  const prefs = currentPrefs || {};
  const isEn = prefs.language === 'en';
  const L = I18N[isEn ? 'en' : 'zh-CN'];
  if (!lastUsageData) {
    container.innerHTML = '<div class="empty">' + L.uLoading + '</div>';
    return;
  }
  const stats = lastUsageData;
  const todayYmd = stats.todayYmd || uFmtYmd(new Date());
  const curMonth = todayYmd.slice(0, 7);
  if (!usageMonthYm) usageMonthYm = curMonth;
  const daysObj = stats.days || {};
  const allDayKeys = Object.keys(daysObj).sort();
  const minMonth = allDayKeys[0] ? allDayKeys[0].slice(0, 7) : curMonth;
  if (usageMonthYm > curMonth) usageMonthYm = curMonth;
  if (usageMonthYm < minMonth) usageMonthYm = minMonth;
  const prefsKey = (isEn ? 'en' : 'zh') + '|' + (prefs.showCostEstimate !== false ? '1' : '0');
  const renderSig = [
    stats.generatedAtMs || 0,
    stats.usageStatus || 'ready',
    todayYmd,
    stats.dbCount || 0,
    prefsKey,
    usageRange,
    usageMonthYm,
    usageMonthChart,
    usageAllChart,
    usageStackBy,
    usageSelDay,
    usageSelHour,
  ].join('|');
  // A partial scan can change live totals while preserving the last complete timestamp.
  if (!force && stats.usageStatus !== 'stale' && renderSig === lastUsageSig && lastUsageHtml) return;
  lastUsageSig = renderSig;
  lastUsagePrefsKey = prefsKey;

  usageTipMap = new Map();
  const dayBucketFor = (ymd) => {
    const b = uEmptyAgg(ymd, ymd.slice(5));
    if (daysObj[ymd]) uMergeInto(b, daysObj[ymd]);
    b.tipKey = 'd:' + ymd;
    b.tipTitle = ymd + ' (' + L.uWeekdays[uWeekdayMon0(ymd)] + ')';
    usageTipMap.set(b.tipKey, b);
    return b;
  };

  let buckets = [];
  let chartTitle = L.uTitleMonth;
  let barOpts = { showTop: false, xStep: 0, dayClick: false, hourClick: false };
  if (usageRange === 'today') {
    chartTitle = L.uTitleToday;
    buckets = (stats.todayHours || []).map((hb, h) => {
      const b = uEmptyAgg(String(h), String(h).padStart(2, '0'));
      uMergeInto(b, hb);
      b.tipKey = 'h:' + h;
      b.tipTitle = todayYmd + ' ' + String(h).padStart(2, '0') + ':00';
      usageTipMap.set(b.tipKey, b);
      return b;
    });
    barOpts = { showTop: false, xStep: 4, hourClick: true };
  } else if (usageRange === 'week') {
    chartTitle = L.uTitleWeek;
    const monYmd = uAddDays(todayYmd, -uWeekdayMon0(todayYmd));
    for (let i = 0; i < 7; i++) {
      const d = uAddDays(monYmd, i);
      const b = dayBucketFor(d);
      b.label = L.uWeekdays[i];
      buckets.push(b);
    }
    barOpts = { showTop: true, xStep: 0, dayClick: true };
  } else if (usageRange === 'month') {
    chartTitle = L.uTitleMonth;
    const [yy, mm] = usageMonthYm.split('-').map(Number);
    const dim = new Date(yy, mm, 0).getDate();
    for (let d = 1; d <= dim; d++) {
      const ymd = usageMonthYm + '-' + String(d).padStart(2, '0');
      const b = dayBucketFor(ymd);
      b.label = String(d);
      buckets.push(b);
    }
    barOpts = { showTop: false, xStep: 5, dayClick: true };
  } else {
    chartTitle = L.uTitleAll;
    const monthMap = new Map();
    for (const ymd of allDayKeys) {
      dayBucketFor(ymd);
      const ym = ymd.slice(0, 7);
      if (!monthMap.has(ym)) monthMap.set(ym, uEmptyAgg(ym, ym.slice(2).replace('-', '/')));
      uMergeInto(monthMap.get(ym), daysObj[ymd]);
    }
    buckets = [...monthMap.values()].map(b => {
      b.tipKey = 'm:' + b.key;
      b.tipTitle = b.key;
      usageTipMap.set(b.tipKey, b);
      return b;
    });
    barOpts = { showTop: true, xStep: buckets.length > 8 ? 2 : 0 };
  }

  const rangeAgg = uEmptyAgg('range', 'range');
  for (const b of buckets) uMergeInto(rangeAgg, b);
  if (usageRange === 'today') rangeAgg.activeDays = rangeAgg.total > 0 ? 1 : 0;

  const selAgg = uEmptyAgg('sel', 'sel');
  if (usageRange === 'today' && usageSelHour >= 0 && buckets[usageSelHour]) {
    uMergeInto(selAgg, buckets[usageSelHour]);
  } else if (usageRange !== 'today' && usageSelDay) {
    uMergeInto(selAgg, dayBucketFor(usageSelDay));
  } else {
    uMergeInto(selAgg, rangeAgg);
  }

  const modelColors = assignModelColors(Object.entries(rangeAgg.byModel).map(([name, st]) => ({ name, total: st.total })));
  const showCost = prefs.showCostEstimate !== false;

  let chartInner = '';
  if (usageRange === 'month' && usageMonthChart === 'calendar') {
    const [yy, mm] = usageMonthYm.split('-').map(Number);
    const lead = uWeekdayMon0(usageMonthYm + '-01');
    const maxM = Math.max(0, ...buckets.map(b => b.total));
    const wds = L.uWeekdays.map(w => '<div class="u-cal-wd">' + esc(w) + '</div>').join('');
    let cells = '';
    for (let i = 0; i < lead; i++) cells += '<div></div>';
    buckets.forEach((b, idx) => {
      const lvl = uHeatLvl(b.total, maxM);
      const isSel = usageSelDay === b.key;
      cells += '<button type="button" class="u-cal-cell u-heat-' + lvl + (isSel ? ' u-sel' : '') + '" data-uday="' + esc(b.key) + '" data-utip="' + esc(b.tipKey) + '">'
        + '<span class="u-cal-num">' + (idx + 1) + '</span>'
        + '<span class="u-cal-val">' + (b.total > 0 ? fmtCompact(b.total) : '') + '</span></button>';
    });
    chartInner = '<div class="u-cal-nav"><button type="button" class="u-nav-btn" data-umonth="-1"' + (usageMonthYm <= minMonth ? ' disabled' : '') + '>&lt;</button><b>' + esc(L.uMonthTitle(yy, mm)) + '</b><button type="button" class="u-nav-btn" data-umonth="1"' + (usageMonthYm >= curMonth ? ' disabled' : '') + '>&gt;</button></div>'
      + '<div class="u-cal-grid">' + wds + cells + '</div>';
  } else if (usageRange === 'all' && usageAllChart === 'heatmap') {
    const weeks = 16;
    const endYmd = uAddDays(todayYmd, 6 - uWeekdayMon0(todayYmd));
    const startYmd = uAddDays(endYmd, -(weeks * 7 - 1));
    const allCells = [];
    let maxH = 0;
    for (let i = 0; i < weeks * 7; i++) {
      const ymd = uAddDays(startYmd, i);
      const b = dayBucketFor(ymd);
      if (b.total > maxH) maxH = b.total;
      allCells.push(b);
    }
    let prevM = '', mHtml = '', colsHtml = '';
    for (let w = 0; w < weeks; w++) {
      const col = allCells.slice(w * 7, w * 7 + 7);
      const ym = col[0].key.slice(0, 7);
      const skipLead = w === 0 && w + 1 < weeks && allCells[(w + 1) * 7].key.slice(0, 7) !== ym;
      const lbl = (!skipLead && ym !== prevM) ? (Number(ym.slice(5)) + (isEn ? '' : '月')) : '';
      prevM = ym;
      mHtml += '<span class="u-heat-month">' + esc(lbl) + '</span>';
      colsHtml += '<div class="u-heat-col">' + col.map(b => {
        const lvl = uHeatLvl(b.total, maxH);
        return '<button type="button" class="u-heat-sq u-heat-' + lvl + (usageSelDay === b.key ? ' u-sel' : '') + '" data-uday="' + esc(b.key) + '" data-utip="' + esc(b.tipKey) + '" aria-label="' + esc(b.key) + '"></button>';
      }).join('') + '</div>';
    }
    const dlbls = [L.uWeekdays[0], '', L.uWeekdays[2], '', L.uWeekdays[4], '', L.uWeekdays[6]].map(x => '<span>' + esc(x) + '</span>').join('');
    chartInner = '<div class="u-heat-months">' + mHtml + '</div>'
      + '<div class="u-heat-body"><div class="u-heat-days">' + dlbls + '</div><div class="u-heat-cols">' + colsHtml + '</div></div>'
      + '<div class="u-heat-foot"><span>' + esc(L.uWeeksHint(weeks)) + '</span><span class="u-scale"><span>' + L.uLess + '</span><span class="u-scale-sq u-heat-0"></span><span class="u-scale-sq u-heat-1"></span><span class="u-scale-sq u-heat-2"></span><span class="u-scale-sq u-heat-3"></span><span class="u-scale-sq u-heat-4"></span><span class="u-scale-sq u-heat-5"></span><span>' + L.uMore + '</span></span></div>';
  } else {
    const legendItems = usageStackBy === 'model'
      ? Object.entries(modelColors).map(([n, c]) => '<span class="u-leg-item"><span class="dot" style="background:' + c + '"></span><span>' + esc(n) + '</span></span>').join('')
      : [
          [TOKEN_TYPE_COLORS.cached, L.uTypeCached],
          [TOKEN_TYPE_COLORS.uncached, L.uTypeUncached],
          [TOKEN_TYPE_COLORS.thinking, L.uTypeThinking],
          [TOKEN_TYPE_COLORS.reply, L.uTypeReply],
        ].map(x => '<span class="u-leg-item"><span class="dot" style="background:' + x[0] + '"></span><span>' + esc(x[1]) + '</span></span>').join('');
    const stackToggle = '<div class="u-toolbar" style="margin-bottom:4px"><span style="font-size:11.5px;color:var(--muted-foreground)">' + (usageRange === 'month' ? esc(usageMonthYm) : '') + '</span><div class="u-seg2"><button type="button" class="u-seg-btn" data-ustack="model" aria-selected="' + (usageStackBy === 'model') + '">' + L.uStackModel + '</button><button type="button" class="u-seg-btn" data-ustack="type" aria-selected="' + (usageStackBy === 'type') + '">' + L.uStackType + '</button></div></div>';
    chartInner = stackToggle + renderUsageBarSvg(buckets, modelColors, L, barOpts) + (legendItems ? '<div class="u-legend">' + legendItems + '</div>' : '');
  }

  const modeSwitch = usageRange === 'month'
    ? '<div class="u-seg2"><button type="button" class="u-seg-btn" data-uchart="month:calendar" aria-selected="' + (usageMonthChart === 'calendar') + '">' + L.uModeCal + '</button><button type="button" class="u-seg-btn" data-uchart="month:bar" aria-selected="' + (usageMonthChart === 'bar') + '">' + L.uModeBar + '</button></div>'
    : usageRange === 'all'
      ? '<div class="u-seg2"><button type="button" class="u-seg-btn" data-uchart="all:heatmap" aria-selected="' + (usageAllChart === 'heatmap') + '">' + L.uModeHeat + '</button><button type="button" class="u-seg-btn" data-uchart="all:bar" aria-selected="' + (usageAllChart === 'bar') + '">' + L.uModeBar + '</button></div>'
      : '';

  const filterBanner = (usageRange === 'today' && usageSelHour >= 0)
    ? '<div class="u-filter"><span>' + esc(L.uFilteredHour(String(usageSelHour).padStart(2, '0'))) + '</span><button type="button" id="u-clear" class="u-clear-btn">' + L.uClearFilter + '</button></div>'
    : (usageRange !== 'today' && usageSelDay)
      ? '<div class="u-filter"><span>' + esc(L.uFilteredDay(usageSelDay)) + '</span><button type="button" id="u-clear" class="u-clear-btn">' + L.uClearFilter + '</button></div>'
      : '';

  const pin = selAgg.uncached + selAgg.cached;
  const hitPct = pin > 0 ? (selAgg.cached / pin) * 100 : null;
  const trackedOut = selAgg.thinkingTrackedOutput !== undefined ? selAgg.thinkingTrackedOutput : selAgg.output;
  const allUnsplit = selAgg.output > 0 && trackedOut === 0 && selAgg.thinking === 0;
  const hasUnsplit = selAgg.output > 0 && trackedOut > 0 && trackedOut < selAgg.output;
  const thinkPct = trackedOut > 0 ? Math.min(100, (selAgg.thinking / trackedOut) * 100) : 0;
  const replyPct = trackedOut > 0 ? Math.max(0, 100 - thinkPct) : (allUnsplit ? 100 : 0);
  const summaryThinkVal = allUnsplit ? ('— / ' + fmtCompact(selAgg.output) + ' (' + L.uUnsplitShort + ')') : (fmtCompact(selAgg.thinking) + ' / ' + fmtCompact(selAgg.reply));
  const summaryThinkNote = allUnsplit ? L.uThinkUnsplit : (hasUnsplit ? (L.uThinkRatio(Math.round(thinkPct)) + ' · ' + L.uThinkExcl) : L.uThinkRatio(Math.round(thinkPct)));
  const selCosts = uCalcCosts(selAgg.byModel);
  const selColors = assignModelColors(Object.entries(selAgg.byModel).map(([name, st]) => ({ name, total: st.total })));
  const selModels = Object.entries(selAgg.byModel).filter(([, st]) => st.total > 0).sort((a, c) => c[1].total - a[1].total);
  const totDenom = Math.max(1, selAgg.total);

  const modelsHtml = selModels.length === 0
    ? '<div class="empty">' + L.uEmpty + '</div>'
    : '<div class="mblocks">' + selModels.map(([name, st]) => {
        const share = (st.total / totDenom) * 100;
        const mPin = st.uncached + st.cached;
        const mHit = mPin > 0 ? (st.cached / mPin) * 100 : null;
        const mTps = st.timedModelSec > 0 ? st.timedOutput / st.timedModelSec : null;
        const mTtft = st.ttftCount > 0 ? st.ttftSum / st.ttftCount : null;
        const mCost = estimateModelCost(name, st.uncached, st.cached, st.output);
        const col = selColors[name] || '#3b82f6';
        const mTracked = st.thinkingTrackedOutput !== undefined ? st.thinkingTrackedOutput : st.output;
        const mUnsplit = (st.output || 0) > 0 && mTracked === 0 && (st.thinking || 0) === 0;
        const mThinkVal = mUnsplit ? ('— / ' + fmtCompact(st.output) + ' (' + L.uUnsplitShort + ')') : (fmtCompact(st.thinking) + ' / ' + fmtCompact(st.reply));
        return '<div class="mblock">'
          + '<div class="mhead"><span class="mname" style="display:inline-flex;align-items:center;gap:6px"><span class="dot" style="background:' + col + '"></span><span style="overflow:hidden;text-overflow:ellipsis" title="' + esc(name) + '">' + esc(name) + '</span></span><span class="mstat">' + fmtCompact(st.total) + ' · ' + share.toFixed(0) + '%</span></div>'
          + '<div class="mbar"><span class="mbar-fill" style="width:' + share.toFixed(1) + '%;background:' + col + '"></span></div>'
          + '<div class="rows" style="gap:4px;font-size:12px">'
          + '<div class="row"><span class="row-k">' + L.reqCountLabel + '</span><span class="row-v">' + esc(L.reqsUnit(st.reqs)) + '</span></div>'
          + '<div class="row"><span class="row-k">' + L.cacheHit + '</span><span class="row-v">' + fmtPct(mHit, 1) + '</span></div>'
          + '<div class="row"><span class="row-k">' + L.uncachedIn + ' / ' + L.cachedRead + '</span><span class="row-v">' + fmtCompact(st.uncached) + ' / ' + fmtCompact(st.cached) + '</span></div>'
          + '<div class="row"><span class="row-k">' + L.uThinkReply + '</span><span class="row-v">' + esc(mThinkVal) + '</span></div>'
          + '<div class="row"><span class="row-k">' + L.avgTtft + ' / TPS</span><span class="row-v">' + esc(mTtft != null ? fmtDur(mTtft, isEn) : '—') + ' · ' + esc(fmtTps(mTps)) + '</span></div>'
          + (showCost ? '<div class="row"><span class="row-k">' + L.uCostLabel + '</span><span class="row-v">' + uFmtUsd(mCost.actualUsd) + '</span></div>' : '')
          + '</div></div>';
      }).join('') + '</div>';

  const nextHtml = '<div class="cards">'
    + '<div class="u-seg4">'
    + ['today', 'week', 'month', 'all'].map(r => '<button type="button" class="u-seg-btn" data-urange="' + r + '" aria-selected="' + (usageRange === r) + '">' + L['uRange' + r[0].toUpperCase() + r.slice(1)] + '</button>').join('')
    + '</div>'
    + '<div class="card"><div class="card-head"><span class="card-title">' + SVG_CTX + '<span>' + esc(chartTitle) + '</span></span>' + modeSwitch + '</div>' + chartInner + '</div>'
    + filterBanner
    + '<div class="card">'
    + '<div class="card-head"><span class="card-title">' + SVG_DB + '<span>' + L.uSummaryTitle + '</span></span><span class="card-val">' + fmtExact(selAgg.total) + ' tok</span></div>'
    + '<div class="u-kpi-grid">'
    + '<div class="u-kpi-box"><div class="u-kpi-k">' + L.cacheHit + '</div><div class="u-kpi-v">' + fmtPct(hitPct, 1) + '</div></div>'
    + '<div class="u-kpi-box"><div class="u-kpi-k">' + L.reqCountLabel + '</div><div class="u-kpi-v">' + esc(L.uActiveDays(selAgg.reqs, selAgg.activeDays || (selAgg.total > 0 ? 1 : 0))) + '</div></div>'
    + '</div>'
    + '<div class="rows">'
    + '<div class="row"><span class="row-k">' + L.cachedRead + ' / ' + L.uncachedIn + '</span><span class="row-v">' + fmtCompact(selAgg.cached) + ' / ' + fmtCompact(selAgg.uncached) + '</span></div>'
    + '<div class="row"><span class="row-k">' + L.uThinkReply + '</span><span class="row-v">' + esc(summaryThinkVal) + '</span></div>'
    + '<div class="u-think-bar"><span style="width:' + thinkPct.toFixed(1) + '%;background:' + TOKEN_TYPE_COLORS.thinking + '"></span><span style="width:' + replyPct.toFixed(1) + '%;background:' + TOKEN_TYPE_COLORS.reply + '"></span></div>'
    + '<div style="font-size:11.5px;color:var(--muted-foreground)">' + esc(summaryThinkNote) + '</div>'
    + (showCost ? '<div class="divider"></div><div class="row"><span class="row-k">' + L.uCostLabel + '</span><span class="row-v">' + uFmtUsd(selCosts.actualUsd) + '</span></div><div class="row"><span class="row-k">' + L.uSavedLabel + '</span><span class="row-v badge-ok">' + uFmtUsd(selCosts.savedUsd) + '</span></div>' : '')
    + '</div></div>'
    + '<div class="card"><div class="card-head"><span class="card-title">' + SVG_GAUGE + '<span>' + L.uModelsTitle + '</span></span><span class="card-val">' + esc(L.modelsCount(selModels.length)) + '</span></div>' + modelsHtml + '</div>'
    + '</div>';

  if (force || nextHtml !== lastUsageHtml) {
    container.innerHTML = nextHtml;
    lastUsageHtml = nextHtml;
  }
}
