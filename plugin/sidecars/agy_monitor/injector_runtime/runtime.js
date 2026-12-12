/**
 * Self-contained browser runtime installed inside Antigravity renderer pages via CDP.
 * Renders:
 *  1) AGY Monitor pills below the composer box (Session Stats | Token Usage | Context Ring | Model Quota)
 *  2) Per-turn usage pill ("用量 XXX tok") in each completed assistant turn footer
 */
function installRuntime(ownerTs, codeHash) {
  if (globalThis.__agyMonitorDeck?.owner > ownerTs) return 'superseded';
  if (globalThis.__agyMonitorDeck?.owner === ownerTs && globalThis.__agyMonitorDeck?.hash === codeHash) return true;
  globalThis.__agyMonitorDeck?.dispose?.();

  const state = {
    owner: ownerTs,
    hash: codeHash,
    lastData: null,
    lastPath: location.pathname,
    matchedTurnFooters: 0,
    footerMounted: false,
  };
  let clockTimer = null;
  let cacheClock = null;
  let quotaGroup = null;
  let quotaBuckets = [];

  function ensurePopoverHost() {
    let popHost = document.getElementById('agy-monitor-popover-host');
    if (!popHost) {
      popHost = document.createElement('div');
      popHost.id = 'agy-monitor-popover-host';
      popHost.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483640;';
      const shadow = popHost.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      style.textContent = POPOVER_CSS;
      const card = document.createElement('div');
      card.className = 'agm-card';
      card.hidden = true;
      shadow.append(style, card);
      document.body.appendChild(popHost);
    }
    return popHost;
  }

  let activeAnchor = null;
  let pinnedAnchor = null;
  let hideTimer = null;
  let activeSubTab = 'summary';
  let activeGetHtml = null;

  function setCardContent(card, html, resetScroll = false) {
    if (card._lastHtml === html) {
      if (resetScroll) card.scrollTop = 0;
      return;
    }
    const prevScroll = resetScroll ? 0 : (card.scrollTop || 0);
    card._lastHtml = html;
    card.innerHTML = html;
    card.scrollTop = prevScroll;
    for (const btn of card.querySelectorAll('.agm-subtab')) {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const nextTab = btn.getAttribute('data-agm-subtab') || 'summary';
        if (activeSubTab === nextTab && pinnedAnchor === activeAnchor) return;
        activeSubTab = nextTab;
        if (activeAnchor) {
          pinnedAnchor = activeAnchor;
          if (activeGetHtml) showCard(activeAnchor, activeGetHtml(activeSubTab), true, true);
        }
      });
    }
  }

  function showCard(anchorEl, html, pin = false, resetScroll = false) {
    clearTimeout(hideTimer);
    const switchingAnchor = anchorEl !== activeAnchor;
    if (switchingAnchor) activeSubTab = 'summary';
    const popHost = ensurePopoverHost();
    const card = popHost.shadowRoot.querySelector('.agm-card');
    setCardContent(card, html, resetScroll || switchingAnchor);
    card.hidden = false;
    card.classList.remove('visible');
    activeAnchor = anchorEl;
    if (pin) {
      pinnedAnchor = anchorEl;
      card.classList.add('pinned');
    } else if (pinnedAnchor !== anchorEl) {
      card.classList.remove('pinned');
    }

    card.style.left = '0px';
    card.style.top = '0px';
    const rect = anchorEl.getBoundingClientRect();
    const cr = card.getBoundingClientRect();
    let left = rect.left + rect.width / 2 - cr.width / 2;
    left = Math.max(8, Math.min(left, window.innerWidth - cr.width - 8));
    let top = rect.top - cr.height - 8;
    if (top < 8) top = Math.max(8, Math.min(window.innerHeight - cr.height - 8, rect.bottom + 8));
    card.style.left = Math.round(left) + 'px';
    card.style.top = Math.round(top) + 'px';
    requestAnimationFrame(() => card.classList.add('visible'));
  }

  function scheduleHide(anchorEl) {
    if (pinnedAnchor && pinnedAnchor === anchorEl) return;
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (pinnedAnchor) return;
      const popHost = document.getElementById('agy-monitor-popover-host');
      const card = popHost?.shadowRoot?.querySelector('.agm-card');
      if (card) {
        card.classList.remove('visible');
        card.classList.remove('pinned');
        card.hidden = true;
        card._lastHtml = '';
        card.scrollTop = 0;
      }
      activeAnchor = null;
      activeGetHtml = null;
      activeSubTab = 'summary';
    }, 90);
  }

  function closeCard() {
    clearTimeout(hideTimer);
    pinnedAnchor = null;
    activeAnchor = null;
    activeGetHtml = null;
    activeSubTab = 'summary';
    const popHost = document.getElementById('agy-monitor-popover-host');
    const card = popHost?.shadowRoot?.querySelector('.agm-card');
    if (card) {
      card.classList.remove('visible');
      card.classList.remove('pinned');
      card.hidden = true;
      card._lastHtml = '';
      card.scrollTop = 0;
    }
  }

  function bindCardInteractions(pillEl, getHtml) {
    pillEl.addEventListener('mouseenter', () => {
      if (pinnedAnchor) return;
      const tab = activeAnchor === pillEl ? activeSubTab : 'summary';
      activeGetHtml = getHtml;
      showCard(pillEl, getHtml(tab), false);
    });
    pillEl.addEventListener('mouseleave', () => scheduleHide(pillEl));
    pillEl.addEventListener('click', (e) => {
      e.stopPropagation();
      if (pinnedAnchor === pillEl) {
        closeCard();
      } else {
        const tab = activeAnchor === pillEl ? activeSubTab : 'summary';
        activeGetHtml = getHtml;
        showCard(pillEl, getHtml(tab), true);
      }
    });
  }

  const onDocClick = (e) => {
    const popHost = document.getElementById('agy-monitor-popover-host');
    const path = e.composedPath();
    if (popHost && path.includes(popHost)) return;
    if (pinnedAnchor && path.includes(pinnedAnchor)) return;
    closeCard();
  };
  const onDocKey = (e) => { if (e.key === 'Escape') closeCard(); };
  document.addEventListener('click', onDocClick);
  document.addEventListener('keydown', onDocKey);

  function ensureLayoutStyle() {
    if (document.getElementById('agy-monitor-layout-style')) return;
    const target = document.head || document.body;
    if (!target) return;
    const st = document.createElement('style');
    st.id = 'agy-monitor-layout-style';
    // Override Tailwind .pb-4 via attribute selector so React style updates cannot restore 16px bottom padding.
    st.textContent = '[data-agy-pad="1"] { padding-bottom: 5px !important; }';
    target.appendChild(st);
  }

  function restoreOuterPad() {
    document.getElementById('agy-monitor-layout-style')?.remove();
    for (const el of document.querySelectorAll('[data-agy-pad]')) {
      el.style.paddingBottom = '';
      el.removeAttribute('data-agy-pad');
    }
  }

  function updateFooterClocks() {
    const reading = cacheExpiryDisplay(state.lastData);
    if (cacheClock) {
      if (cacheClock.hidden !== !reading) cacheClock.hidden = !reading;
      if (reading) {
        if (cacheClock.textContent !== reading.text) cacheClock.textContent = reading.text;
        if (cacheClock.title !== reading.title) cacheClock.title = reading.title;
        const windowEnded = String(Boolean(reading.windowEnded));
        if (cacheClock.dataset.windowEnded !== windowEnded) cacheClock.dataset.windowEnded = windowEnded;
        if (cacheClock.dataset.cacheLevel !== reading.level) cacheClock.dataset.cacheLevel = reading.level;
      }
    }
    if (document.hidden) {
      if (clockTimer) clearInterval(clockTimer);
      clockTimer = null;
      return;
    }
    if (activeAnchor?.dataset.k === 'quota') {
      const card = document.getElementById('agy-monitor-popover-host')?.shadowRoot?.querySelector('.agm-card');
      if (card && !card.hidden) updateQuotaResetTimes(card, state.lastData?.prefs?.language === 'en');
    }
    const needsClock = (cacheClock && reading?.ticking)
      || quotaBuckets.some(bucket => Number.isFinite(bucket.resetAtMs));
    if (needsClock && !clockTimer) clockTimer = setInterval(updateFooterClocks, 1000);
    if (!needsClock && clockTimer) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
  }

  function clearFooterClocks() {
    if (clockTimer) clearInterval(clockTimer);
    clockTimer = null;
    cacheClock = null;
    quotaGroup = null;
    quotaBuckets = [];
  }

  function renderFooterStrip(d) {
    const surfaceComposer = document.querySelector('.surface-composer');
    const composerFooter = document.querySelector('.agy-composer-footer');
    const targetParent = surfaceComposer?.parentElement || composerFooter?.parentElement;
    if (!targetParent) {
      state.footerMounted = false;
      clearFooterClocks();
      restoreOuterPad();
      return;
    }
    state.footerMounted = true;
    const enabled = d.prefs?.enableFooterBar !== false;
    let host = document.getElementById('agy-monitor-footer-host');
    if (!enabled) {
      host?.remove();
      clearFooterClocks();
      restoreOuterPad();
      return;
    }
    if (!host) {
      host = document.createElement('div');
      host.id = 'agy-monitor-footer-host';
      host.style.cssText = 'display:flex;align-items:center;justify-content:safe center;width:100%;padding:5px 0 0;flex-shrink:0;overflow-x:auto;scrollbar-width:none;';
      const shadow = host.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      style.textContent = FOOTER_CSS;
      const strip = document.createElement('div');
      strip.className = 'agm-strip';
      strip.innerHTML = `
        <button type="button" class="agm-pill" data-k="session">${SVG_GAUGE}<span data-v="session"></span></button>
        <button type="button" class="agm-pill" data-k="tokens">${SVG_DB}<span data-v="tokens"></span><span data-v="cache-clock" hidden></span></button>
        <button type="button" class="agm-pill" data-k="context"><span data-v="ring"></span><span data-v="context"></span></button>
        <button type="button" class="agm-pill" data-k="quota" hidden><span data-v="quota"></span></button>
      `;
      shadow.append(style, strip);
      bindCardInteractions(strip.querySelector('[data-k="session"]'), (tab) => buildSessionCardHtml(state.lastData, tab));
      bindCardInteractions(strip.querySelector('[data-k="tokens"]'), (tab) => buildTokensCardHtml(state.lastData, tab));
      bindCardInteractions(strip.querySelector('[data-k="context"]'), () => buildContextCardHtml(state.lastData));
      bindCardInteractions(strip.querySelector('[data-k="quota"]'), () => buildQuotaCardHtml(state.lastData, quotaGroup, quotaBuckets));
    }
    const anchorNode = surfaceComposer || composerFooter;
    if (anchorNode && anchorNode.nextElementSibling !== host) {
      anchorNode.after(host);
    } else if (!targetParent.contains(host)) {
      targetParent.appendChild(host);
    }
    const outerPad = (surfaceComposer || composerFooter)?.closest?.('.pb-4');
    if (outerPad) {
      ensureLayoutStyle();
      if (!outerPad.hasAttribute('data-agy-pad')) outerPad.setAttribute('data-agy-pad', '1');
    }

    const L = LABELS[d.prefs?.language === 'en' ? 'en' : 'zh-CN'];
    const strip = host.shadowRoot.querySelector('.agm-strip');
    const s = d.session || {};
    const t = d.tokens || {};
    const c = d.context || {};

    const sEl = strip.querySelector('[data-v="session"]');
    const sText = `${L.turnsSteps(s.turnsCount || 0, s.stepsCount || 0)} · ${fmtTps(s.tps)}`;
    if (sEl.textContent !== sText) sEl.textContent = sText;

    const tEl = strip.querySelector('[data-v="tokens"]');
    const hitStr = fmtPct(t.cacheHitPct, 0);
    const tText = `${fmtCompact(t.total)} tok · ${L.cacheHitPill(hitStr)}`;
    if (tEl.textContent !== tText) tEl.textContent = tText;

    const cPill = strip.querySelector('[data-k="context"]');
    const pct = c.usedPct || 0;
    cPill.style.color = contextColor(pct);
    const rEl = strip.querySelector('[data-v="ring"]');
    const rSvg = makeRingSvg(pct);
    if (rEl.innerHTML !== rSvg) rEl.innerHTML = rSvg;
    const cEl = strip.querySelector('[data-v="context"]');
    const cText = `${pct}%`;
    if (cEl.textContent !== cText) cEl.textContent = cText;

    const isEn = d.prefs?.language === 'en';
    const showQuota = d.prefs?.showQuotaInFooter !== false && !d.cloudPaygo
      && Boolean((d.quotaGroups?.length || d.quotaStatus === 'unavailable') && (s.model || s.modelId));
    quotaGroup = showQuota ? matchQuotaGroup(d.quotaGroups, s) : null;
    quotaBuckets = parseQuotaBuckets(quotaGroup?.buckets, isEn);
    const quotaPill = strip.querySelector('[data-k="quota"]');
    quotaPill.hidden = !showQuota;
    if (quotaPill.hidden && activeAnchor === quotaPill) closeCard();
    if (!quotaPill.hidden) {
      quotaPill.title = quotaStatusText(d, isEn) || (quotaBuckets.length
        ? quotaGroup.displayName || ''
        : isEn ? 'No quota was reported for this model.' : '宿主未上报当前模型的额度。');
      const stale = d.quotaStatus === 'stale' ? (isEn ? 'Stale · ' : '旧数据 · ') : '';
      const quotaText = quotaBuckets.length
        ? stale + quotaBuckets.map(bucket => `${bucket.label} ${bucket.pct}%`).join(' · ')
        : isEn ? 'Quota —' : '配额 —';
      const quotaEl = strip.querySelector('[data-v="quota"]');
      if (quotaEl.textContent !== quotaText) quotaEl.textContent = quotaText;
    }
    cacheClock = strip.querySelector('[data-v="cache-clock"]');
    updateFooterClocks();

    if (pinnedAnchor && host.shadowRoot.contains(pinnedAnchor)) {
      const k = pinnedAnchor.dataset.k;
      const html = k === 'session'
        ? buildSessionCardHtml(d, activeSubTab)
        : k === 'tokens'
          ? buildTokensCardHtml(d, activeSubTab)
          : k === 'quota' ? buildQuotaCardHtml(d, quotaGroup, quotaBuckets) : buildContextCardHtml(d);
      const card = document.getElementById('agy-monitor-popover-host')?.shadowRoot?.querySelector('.agm-card');
      if (card && !card.hidden) setCardContent(card, html);
    }
  }

  function resolveChatRoot(composerFooter) {
    let chatRoot = composerFooter;
    if (!chatRoot) return document;
    for (let i = 0; i < 20 && chatRoot.parentElement && chatRoot.parentElement !== document.body; i++) {
      const p = chatRoot.parentElement;
      const r = p.getBoundingClientRect();
      chatRoot = p;
      if (r.height > window.innerHeight * 0.55 && r.width < window.innerWidth * 0.92 && p.querySelectorAll('button').length >= 8) break;
    }
    return chatRoot || document;
  }

  function findTurnActionBars() {
    const composerFooter = document.querySelector('.agy-composer-footer');
    const cfRect = composerFooter?.getBoundingClientRect();
    const withinChatX = (r) => !cfRect || cfRect.width <= 0 || (r.left >= cfRect.left - 80 && r.right <= cfRect.right + 120);
    const chatScope = resolveChatRoot(composerFooter);
    const results = new Map();

    const scanFeedbackIn = (root) => {
      const feedbackBtns = Array.from(root.querySelectorAll('button, [role="button"]'));
      for (const btn of feedbackBtns) {
        if (btn.closest('.agy-composer-footer, pre, code, .group\\/user-input-step, #agy-monitor-footer-host, #agy-monitor-popover-host')) continue;
        const label = [btn.getAttribute('aria-label'), btn.getAttribute('title'), btn.getAttribute('data-testid')].filter(Boolean).join(' ');
        if (!/(好的回答|Good response|Thumbs up|点赞|helpful)/i.test(label)) continue;
        const r = btn.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0 || r.width > 48 || r.height > 48) continue;
        if (!withinChatX(r)) continue;
        const d1 = btn.parentElement;
        const d2 = d1?.parentElement;
        const d3 = d2?.parentElement;
        const ageEl = d2?.querySelector(':scope > span:not([data-agy-turn-host])') || d3?.querySelector(':scope > span:not([data-agy-turn-host])');
        const barAgeMs = parseRelativeAgeMs(ageEl?.textContent);
        if (d3 && /\bw-full\b/.test(String(d3.className || '')) && /\bjustify-between\b/.test(String(d3.className || ''))) {
          if (!results.has(d3)) results.set(d3, { bar: d3, mode: 'prepend', anchor: d2, barAgeMs, top: r.top });
        } else if (d1 && !results.has(d1)) {
          results.set(d1, { bar: d1, mode: 'append', anchor: null, barAgeMs, top: r.top });
        }
      }
    };

    scanFeedbackIn(chatScope);
    if (results.size === 0 && chatScope !== document) scanFeedbackIn(document);

    if (results.size === 0 && composerFooter) {
      const chatRoot = chatScope === document ? resolveChatRoot(composerFooter) : chatScope;
      const candidates = [];
      for (const btn of chatRoot.querySelectorAll('button, [role="button"]')) {
        if (btn.closest('.agy-composer-footer, pre, code, .group\\/user-input-step, #agy-monitor-footer-host, #agy-monitor-popover-host')) continue;
        const r = btn.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0 || r.width > 44 || r.height > 44 || !withinChatX(r)) continue;
        if (!btn.querySelector('svg')) continue;
        const row = btn.parentElement;
        if (!row || row.closest('.agy-composer-footer, pre, code, .group\\/user-input-step')) continue;
        const rowBtns = Array.from(row.children).filter(el => el.matches?.('button, [role="button"]') && el.querySelector('svg'));
        if (rowBtns.length === 3 || (rowBtns.length >= 2 && rowBtns.length <= 5 && r.top > 72)) {
          const rr = row.getBoundingClientRect();
          if (rr.height > 0 && rr.height <= 48 && (!cfRect || rr.bottom <= cfRect.top + 8)) {
            candidates.push({ el: row, top: rr.top });
          }
        }
      }
      const seen = new Set();
      for (const item of candidates) {
        if (seen.has(item.el)) continue;
        seen.add(item.el);
        if (!candidates.some(other => other.el !== item.el && item.el.contains(other.el))) {
          results.set(item.el, { bar: item.el, mode: 'append', anchor: null, top: item.top });
        }
      }
    }

    const list = Array.from(results.values());
    list.sort((a, b) => a.top - b.top);
    return list;
  }

  function renderTurnPills(d) {
    if (d.prefs?.enableTurnPills === false) {
      for (const el of document.querySelectorAll('[data-agy-turn-host]')) el.remove();
      state.matchedTurnFooters = 0;
      return;
    }
    const entries = findTurnActionBars();
    state.matchedTurnFooters = entries.length;
    const completed = (d.turns || []).filter(t => t.completed && t.hasReply && t.total > 0);
    const matchedPairs = matchTurnBarsToCompleted(entries, completed);
    const L = LABELS[d.prefs?.language === 'en' ? 'en' : 'zh-CN'];

    const usedBars = new Set();
    for (const { entry, turn } of matchedPairs) {
      const { bar, mode, anchor } = entry;
      usedBars.add(bar);

      let host = bar.querySelector(':scope > [data-agy-turn-host]');
      if (!host) {
        host = document.createElement('span');
        host.setAttribute('data-agy-turn-host', '1');
        host.style.cssText = mode === 'prepend'
          ? 'display:inline-flex;align-items:center;flex-shrink:0;'
          : 'display:inline-flex;align-items:center;margin-left:6px;flex-shrink:0;';
        const shadow = host.attachShadow({ mode: 'open' });
        const style = document.createElement('style');
        style.textContent = TURN_PILL_CSS;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'agm-turn-pill';
        btn.innerHTML = `${SVG_DB}<span data-v="txt"></span>`;
        shadow.append(style, btn);
        bindCardInteractions(btn, (tab) => buildTurnCardHtml(host._turnData, state.lastData?.prefs, tab));
        if (mode === 'prepend' && anchor && anchor.parentElement === bar) {
          bar.insertBefore(host, anchor);
        } else {
          bar.appendChild(host);
        }
      }
      host._turnData = turn;
      const txtEl = host.shadowRoot.querySelector('[data-v="txt"]');
      const label = L.turnPill(fmtCompact(turn.total));
      if (txtEl.textContent !== label) txtEl.textContent = label;
      if (pinnedAnchor && host.shadowRoot.contains(pinnedAnchor)) {
        const card = document.getElementById('agy-monitor-popover-host')?.shadowRoot?.querySelector('.agm-card');
        if (card && !card.hidden) setCardContent(card, buildTurnCardHtml(turn, d.prefs, activeSubTab));
      }
    }

    for (const stale of document.querySelectorAll('[data-agy-turn-host]')) {
      if (!usedBars.has(stale.parentElement)) stale.remove();
    }
  }

  function clearOnNavigation() {
    if (state.lastPath === location.pathname) return;
    state.lastPath = location.pathname;
    state.lastData = null;
    state.matchedTurnFooters = 0;
    state.footerMounted = false;
    closeCard();
    clearFooterClocks();
    document.getElementById('agy-monitor-footer-host')?.remove();
    document.getElementById('agy-monitor-popover-host')?.remove();
    for (const el of document.querySelectorAll('[data-agy-turn-host]')) el.remove();
    restoreOuterPad();
  }

  let rafId = 0;
  let throttleTimer = 0;
  let lastRenderAt = 0;
  const runRenderFrame = () => {
    throttleTimer = 0;
    if (!state.lastData || rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      clearOnNavigation();
      if (!state.lastData) return;
      lastRenderAt = Date.now();
      renderFooterStrip(state.lastData);
      renderTurnPills(state.lastData);
    });
  };
  const scheduleRender = () => {
    if (!state.lastData || rafId || throttleTimer) return;
    const elapsed = Date.now() - lastRenderAt;
    if (elapsed >= 120) runRenderFrame();
    else throttleTimer = setTimeout(runRenderFrame, 120 - elapsed);
  };
  const domObs = new MutationObserver((mutations) => {
    clearOnNavigation();
    if (!state.lastData) return;
    if (mutations.every(m => m.target?.closest?.('#agy-monitor-footer-host, #agy-monitor-popover-host, [data-agy-turn-host]'))) return;
    scheduleRender();
  });
  if (document.body) domObs.observe(document.body, { childList: true, subtree: true });
  document.addEventListener('scroll', scheduleRender, true);

  function inspectDomSample() {
    const footerHost = document.getElementById('agy-monitor-footer-host');
    const stripEl = footerHost?.shadowRoot?.querySelector('.agm-strip');
    const fr = stripEl?.getBoundingClientRect() || footerHost?.getBoundingClientRect();
    const sc = document.querySelector('.surface-composer');
    const sr = sc?.getBoundingClientRect();
    return {
      footerOutsideComposer: !!footerHost && !!sc && !sc.contains(footerHost),
      composerCenterX: sr ? Math.round(sr.left + sr.width / 2) : null,
      stripCenterX: fr ? Math.round(fr.left + fr.width / 2) : null,
      composerRect: sr ? [Math.round(sr.left), Math.round(sr.top), Math.round(sr.width), Math.round(sr.bottom)] : null,
      footerStripRect: fr ? [Math.round(fr.left), Math.round(fr.top), Math.round(fr.width), Math.round(fr.bottom)] : null,
      winH: window.innerHeight,
      matchedTurnFooters: state.matchedTurnFooters,
      turnPillsDom: document.querySelectorAll('[data-agy-turn-host]').length,
    };
  }

  globalThis.addEventListener?.('popstate', clearOnNavigation);
  globalThis.navigation?.addEventListener?.('currententrychange', clearOnNavigation);
  document.addEventListener('visibilitychange', updateFooterClocks);
  globalThis.__agyMonitorDeck = {
    owner: ownerTs,
    hash: codeHash,
    readState(expectedOwner, wantSample = false) {
      if (state.owner > expectedOwner) return 'superseded';
      clearOnNavigation();
      return {
        owner: state.owner,
        hash: state.hash,
        href: location.href.split('?')[0],
        path: location.pathname,
        focused: typeof document.hasFocus === 'function' ? document.hasFocus() : false,
        hasData: !!state.lastData,
        hasFooter: !!document.querySelector('.surface-composer, .agy-composer-footer > div:first-child'),
        matchedTurnFooters: state.matchedTurnFooters,
        sample: wantSample ? inspectDomSample() : null,
      };
    },
    apply(data, path, expectedOwner) {
      if (state.owner > expectedOwner) return 'superseded';
      clearOnNavigation();
      if (path !== location.pathname) return false;
      const pathId = path.match(/\/c\/([0-9a-f-]{36})(?:\/|$)/i)?.[1] || '';
      if (data?.conversationId && data.conversationId !== pathId) return false;
      state.lastData = data;
      state.lastPath = path;
      state.applyCalls = (state.applyCalls || 0) + 1;
      lastRenderAt = Date.now();
      renderFooterStrip(data);
      renderTurnPills(data);
      return true;
    },
    dispose() {
      clearFooterClocks();
      globalThis.removeEventListener?.('popstate', clearOnNavigation);
      globalThis.navigation?.removeEventListener?.('currententrychange', clearOnNavigation);
      document.removeEventListener('visibilitychange', updateFooterClocks);
      domObs.disconnect();
      document.removeEventListener('scroll', scheduleRender, true);
      if (throttleTimer) clearTimeout(throttleTimer);
      if (rafId) cancelAnimationFrame(rafId);
      document.removeEventListener('click', onDocClick);
      document.removeEventListener('keydown', onDocKey);
      document.getElementById('agy-monitor-footer-host')?.remove();
      document.getElementById('agy-monitor-popover-host')?.remove();
      for (const el of document.querySelectorAll('[data-agy-turn-host]')) el.remove();
      restoreOuterPad();
      if (globalThis.__agyMonitorDeck === this) delete globalThis.__agyMonitorDeck;
    },
  };
  return true;
}
