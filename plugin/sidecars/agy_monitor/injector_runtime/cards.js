function contextColor(pct) {
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  // Smooth gradient from green (142deg) to yellow-green (82deg), never orange or red.
  const hue = Math.round(142 - (p / 100) * 60);
  const sat = Math.round(68 - (p / 100) * 4);
  return `light-dark(hsl(${hue}, ${sat}%, 34%), hsl(${hue}, ${sat}%, 50%))`;
}

function makeRingSvg(pct) {
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  const r = 6.9;
  const c = 2 * Math.PI * r;
  const off = c * (1 - p / 100);
  const stroke = contextColor(p);
  return `<svg class="agm-ring" viewBox="0 0 18 18" style="display:block;width:13.5px;height:13.5px;transform:rotate(-90deg);flex-shrink:0"><circle cx="9" cy="9" r="${r}" fill="none" stroke="rgba(142,142,147,0.44)" stroke-width="2.2"/><circle cx="9" cy="9" r="${r}" fill="none" stroke="currentColor" style="stroke:${stroke}" stroke-width="2.2" stroke-linecap="round" stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${off.toFixed(2)}"/></svg>`;
}

function buildSubTabsHtml(count, activeTab, L) {
  if (!(count > 1)) return '';
  return `
    <div class="agm-subtabs" role="tablist">
      <button type="button" class="agm-subtab" data-agm-subtab="summary" aria-selected="${activeTab !== 'models' ? 'true' : 'false'}">${L.subTabSummary}</button>
      <button type="button" class="agm-subtab" data-agm-subtab="models" aria-selected="${activeTab === 'models' ? 'true' : 'false'}">${esc(L.subTabModels(count))}</button>
    </div>`;
}

function buildModelsPanelHtml(models, L, isEn, mode) {
  const showTokens = mode === 'tokens' || mode === 'turn';
  const showTiming = mode === 'session' || mode === 'turn';
  return '<div class="agm-mblocks">' + models.map(m => {
    const hitPct = m.cacheHitPct != null ? Math.max(0, Math.min(100, m.cacheHitPct)) : 0;
    const headStat = mode === 'session'
      ? `${esc(L.reqsUnit(m.reqCount || 0))} · ${fmtCompact(m.total || 0)} tok`
      : `${fmtCompact(m.total || 0)} tok · ${esc(L.reqsUnit(m.reqCount || 0))}`;
    const rows = [
      `<div class="agm-row"><span class="agm-row-k">${L.cacheHit}</span><span class="agm-row-v">${fmtPct(m.cacheHitPct, 1)}</span></div>`,
    ];
    if (showTokens) {
      rows.push(
        `<div class="agm-row"><span class="agm-row-k">${L.uncachedIn}</span><span class="agm-row-v">${fmtExact(m.uncached)} tok</span></div>`,
        `<div class="agm-row"><span class="agm-row-k">${L.cachedRead}</span><span class="agm-row-v">${fmtExact(m.cached)} tok</span></div>`,
        `<div class="agm-row"><span class="agm-row-k">${L.output}</span><span class="agm-row-v">${fmtExact(m.output)} tok</span></div>`,
      );
    }
    if (showTiming) {
      rows.push(
        `<div class="agm-row"><span class="agm-row-k">${L.modelTime}</span><span class="agm-row-v">${esc(fmtDur(m.modelSec || 0, isEn))}</span></div>`,
        `<div class="agm-row"><span class="agm-row-k">${L.avgTtft}</span><span class="agm-row-v">${esc(m.avgTtftSec != null ? fmtDur(m.avgTtftSec, isEn) : '—')}</span></div>`,
        `<div class="agm-row"><span class="agm-row-k">${L.outputTps}</span><span class="agm-row-v">${esc(fmtTps(m.tps))}</span></div>`,
      );
    }
    return `
      <div class="agm-mblock">
        <div class="agm-mhead">
          <span class="agm-mname" title="${esc(m.model)}">${esc(m.model)}</span>
          <span class="agm-mstat">${headStat}</span>
        </div>
        <div class="agm-mbar"><span class="agm-mbar-fill" style="width:${hitPct.toFixed(1)}%"></span></div>
        <div class="agm-mrows">${rows.join('')}</div>
      </div>`;
  }).join('') + '</div>';
}

function buildSessionCardHtml(d, subTab = 'summary') {
  const L = LABELS[d.prefs?.language === 'en' ? 'en' : 'zh-CN'];
  const isEn = d.prefs?.language === 'en';
  const s = d.session || {};
  const mb = Array.isArray(s.modelBreakdown) ? s.modelBreakdown : [];
  const tab = subTab === 'models' && mb.length > 1 ? 'models' : 'summary';
  const subVal = (s.subagentCount || 0) > 0
    ? L.subagentsSummary(s.subagentCount, s.subagentStepsCount || 0)
    : L.subagentsNone;
  const body = tab === 'models'
    ? buildModelsPanelHtml(mb, L, isEn, 'session')
    : `
    <div class="agm-rows">
      <div class="agm-row"><span class="agm-row-k">${L.modelTime}</span><span class="agm-row-v">${esc(fmtDur(s.modelSec, isEn))}</span></div>
      <div class="agm-row"><span class="agm-row-k">${L.toolTime}</span><span class="agm-row-v">${esc(fmtDur(s.toolSec, isEn))}</span></div>
      <div class="agm-row"><span class="agm-row-k">${L.avgTtft}</span><span class="agm-row-v">${esc(s.avgTtftSec != null ? fmtDur(s.avgTtftSec, isEn) : '—')}</span></div>
      <div class="agm-row"><span class="agm-row-k">${L.outputTps}</span><span class="agm-row-v">${esc(fmtTps(s.tps))}</span></div>
      <div class="agm-divider"></div>
      <div class="agm-row"><span class="agm-row-k">${L.compactions}</span><span class="agm-row-v">${esc(L.timesUnit(s.compactionsCount || 0))}</span></div>
      <div class="agm-row"><span class="agm-row-k">${L.subagents}</span><span class="agm-row-v">${esc(subVal)}</span></div>
    </div>`;
  return `
    <div class="agm-head">
      <span class="agm-head-left">${SVG_GAUGE}<span>${L.sessionTitle}</span></span>
      <span class="agm-head-right">${esc(L.turnsSteps(s.turnsCount || 0, s.stepsCount || 0))}</span>
    </div>
    ${buildSubTabsHtml(mb.length, tab, L)}
    ${body}`;
}

function buildTokensCardHtml(d, subTab = 'summary') {
  const isEn = d.prefs?.language === 'en';
  const L = LABELS[isEn ? 'en' : 'zh-CN'];
  const t = d.tokens || {};
  const mb = Array.isArray(d.session?.modelBreakdown) ? d.session.modelBreakdown : [];
  const tab = subTab === 'models' && mb.length > 1 ? 'models' : 'summary';
  const subCount = d.session?.subagentCount || 0;
  const subRow = (t.subagentTotal || 0) > 0
    ? `<div class="agm-divider"></div><div class="agm-row"><span class="agm-row-k">${L.inclSubagents}</span><span class="agm-row-v">${fmtExact(t.subagentTotal)} tok (${esc(L.subagentCountUnit(subCount))})</span></div>`
    : '';
  const body = tab === 'models'
    ? buildModelsPanelHtml(mb, L, isEn, 'tokens')
    : `
    <div class="agm-rows">
      <div class="agm-row"><span class="agm-row-k">${L.cacheHit}</span><span class="agm-row-v">${fmtPct(t.cacheHitPct, 0)}</span></div>
      <div class="agm-row"><span class="agm-row-k">${L.uncachedIn}</span><span class="agm-row-v">${fmtExact(t.uncached)} tok</span></div>
      <div class="agm-row"><span class="agm-row-k">${L.cachedRead}</span><span class="agm-row-v">${fmtExact(t.cached)} tok</span></div>
      <div class="agm-row"><span class="agm-row-k">${L.output}</span><span class="agm-row-v">${fmtExact(t.output)} tok</span></div>
      ${subRow}
    </div>`;
  return `
    <div class="agm-head">
      <span class="agm-head-left">${SVG_DB}<span>${L.tokTitle}</span></span>
      <span class="agm-head-right">${fmtExact(t.total)} tok</span>
    </div>
    ${buildSubTabsHtml(mb.length, tab, L)}
    ${body}`;
}

function buildContextCardHtml(d) {
  const isEn = d.prefs?.language === 'en';
  const L = LABELS[isEn ? 'en' : 'zh-CN'];
  const c = d.context || {};
  const max = c.maxTokens || 0;
  const used = c.usedTokens || 0;
  const cats = Array.isArray(c.categories) ? c.categories : [];
  const catSum = cats.reduce((s, item) => s + (item.tokens || 0), 0);
  const barDenom = max > 0 ? Math.max(max, catSum) : Math.max(1, catSum);
  const segs = cats.map(item => {
    const w = Math.max(0.5, (item.tokens / barDenom) * 100);
    return `<span class="agm-bar-seg" style="width:${w.toFixed(2)}%;background:${esc(item.color)}"></span>`;
  }).join('');
  const rows = cats.map(item => `
    <div class="agm-row">
      <span class="agm-row-k"><span class="agm-dot" style="background:${esc(item.color)}"></span><span>${esc(isEn ? item.en : item.zh)}</span></span>
      <span class="agm-row-v">~${fmtCompact(item.tokens)}</span>
    </div>`).join('');
  return `
    <div class="agm-ctx-head">
      <span class="agm-ctx-title">${L.ctxTitle}<b>${c.usedPct || 0}%</b></span>
      <span class="agm-ctx-frac">~${fmtCompact(used)} / ${max > 0 ? fmtCompact(max) : '--'}</span>
    </div>
    <div class="agm-bar">${segs}</div>
    <div class="agm-rows">${rows}</div>
    ${cats.length > 0 ? `<div style="font-size:10.5px;color:var(--muted-foreground, light-dark(#71717a, #a1a1aa));margin-top:6px;line-height:1.35">${esc(L.ctxEstNote)}</div>` : ''}`;
}

function buildTurnCardHtml(turn, prefs, subTab = 'summary') {
  const isEn = prefs?.language === 'en';
  const L = LABELS[isEn ? 'en' : 'zh-CN'];
  const mb = Array.isArray(turn.modelBreakdown) ? turn.modelBreakdown : [];
  const tab = subTab === 'models' && mb.length > 1 ? 'models' : 'summary';
  const modelRowsHtml = mb.length > 1
    ? `<div class="agm-row"><span class="agm-row-k">${L.modelLabel}</span><span class="agm-row-v">${esc(L.modelsCount(mb.length))}</span></div>`
      + mb.map(m => `<div class="agm-row agm-subrow"><span class="agm-row-k" title="${esc(m.model)}">${esc(m.model)}</span><span class="agm-row-v">${esc(L.reqsUnit(m.reqCount || 0))}</span></div>`).join('')
    : `<div class="agm-row"><span class="agm-row-k">${L.modelLabel}</span><span class="agm-row-v" title="${esc(turn.model || turn.modelId)}">${esc(turn.model || turn.modelId || '—')}</span></div>`;
  const subTip = (turn.subagents || [])
    .map(sa => `${sa.role || sa.type}: ${fmtExact(sa.totalTokens || 0)} tok (${sa.stepsCount || 0} ${isEn ? 'steps' : '步'})`)
    .join('\n');
  const subRowHtml = (turn.subagentCount || 0) > 0
    ? `<div class="agm-row"><span class="agm-row-k">${L.subagents}</span><span class="agm-row-v" title="${esc(subTip)}">${esc(L.subagentTurnSummary(turn.subagentCount, fmtCompact(turn.subagentTokens || 0), turn.subagentSteps || 0))}</span></div>`
    : '';
  const compRowHtml = (turn.compactionsCount || 0) > 0
    ? `<div class="agm-row"><span class="agm-row-k">${L.compactions}</span><span class="agm-row-v">${esc(L.timesUnit(turn.compactionsCount))}</span></div>`
    : '';
  const body = tab === 'models'
    ? buildModelsPanelHtml(mb, L, isEn, 'turn')
    : `
    <div class="agm-rows">
      ${modelRowsHtml}
      <div class="agm-row"><span class="agm-row-k">${L.cacheHit}</span><span class="agm-row-v">${fmtPct(turn.cacheHitPct, 1)}</span></div>
      <div class="agm-row"><span class="agm-row-k">${L.uncachedIn}</span><span class="agm-row-v">${fmtExact(turn.uncached)} tok</span></div>
      <div class="agm-row"><span class="agm-row-k">${L.cachedRead}</span><span class="agm-row-v">${fmtExact(turn.cached)} tok</span></div>
      <div class="agm-row"><span class="agm-row-k">${L.output}</span><span class="agm-row-v">${fmtExact(turn.output)} tok</span></div>
      <div class="agm-divider"></div>
      <div class="agm-row"><span class="agm-row-k">${L.turnSteps}</span><span class="agm-row-v">${esc(L.stepsUnit(turn.stepsCount || 0))}</span></div>
      ${subRowHtml}
      <div class="agm-row"><span class="agm-row-k">${L.modelTime}</span><span class="agm-row-v">${esc(fmtDur(turn.modelSec || 0, isEn))}</span></div>
      <div class="agm-row"><span class="agm-row-k">${L.toolTime}</span><span class="agm-row-v">${esc(fmtDur(turn.toolSec || 0, isEn))}</span></div>
      <div class="agm-row"><span class="agm-row-k">${L.avgTtft}</span><span class="agm-row-v">${esc(turn.avgTtftSec != null ? fmtDur(turn.avgTtftSec, isEn) : '—')}</span></div>
      <div class="agm-row"><span class="agm-row-k">${L.outputTps}</span><span class="agm-row-v">${esc(fmtTps(turn.tps))}</span></div>
      ${compRowHtml}
    </div>`;
  return `
    <div class="agm-head">
      <span class="agm-head-left">${SVG_DB}<span>${L.turnTitle}</span></span>
      <span class="agm-head-right">${fmtExact(turn.total)} tok</span>
    </div>
    ${buildSubTabsHtml(mb.length, tab, L)}
    ${body}`;
}

function buildQuotaCardHtml(d, quotaGroup, quotaBuckets) {
  const isEn = d.prefs?.language === 'en';
  const status = quotaStatusText(d, isEn);
  const note = status ? `<div class="agm-row"><span class="agm-row-k">${esc(status)}</span></div>` : '';
  if (!quotaBuckets.length) {
    const text = isEn ? 'No quota was reported for this model.' : '宿主未上报当前模型的额度。';
    return note || `<div class="agm-row"><span class="agm-row-k">${text}</span></div>`;
  }
  const rows = quotaBuckets.map(bucket => {
    const reset = Number.isFinite(bucket.resetAtMs)
      ? `<div class="agm-row"><span class="agm-row-k" data-quota-reset="${bucket.resetAtMs}">${esc(quotaResetDisplay(bucket.resetAtMs, isEn))}</span></div>`
      : '';
    return `<div class="agm-row"><span class="agm-row-k">${esc(bucket.label)}</span><span class="agm-row-v">${bucket.pct}%</span></div>
      <div class="agm-bar"><span style="width:${bucket.pct}%;background:${contextColor(100 - bucket.pct)}"></span></div>${reset}`;
  }).join('');
  return `<div class="agm-ctx-head"><span class="agm-ctx-title">${esc(quotaGroup.displayName || (isEn ? 'Model quota' : '模型配额'))}</span></div>
    <div class="agm-rows">${note}${rows}</div>`;
}
