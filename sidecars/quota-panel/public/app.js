const CHART_COLORS = ['#38bdf8', '#10b981', '#a78bfa', '#f59e0b', '#f472b6', '#fb7185'];

const els = {
  app: document.getElementById('app'),
  statusDot: document.getElementById('statusDot'),
  statusText: document.getElementById('statusText'),
  pollSelect: document.getElementById('pollSelect'),
  refreshBtn: document.getElementById('refreshBtn'),
  widgetBtn: document.getElementById('widgetBtn'),
  widgetAutoWrap: document.getElementById('widgetAutoWrap'),
  widgetAutoCheck: document.getElementById('widgetAutoCheck'),
  viewModeBtn: document.getElementById('viewModeBtn'),
  themeBtn: document.getElementById('themeBtn'),
  banner: document.getElementById('banner'),
  planBadge: document.getElementById('planBadge'),
  accountEmail: document.getElementById('accountEmail'),
  lastUpdateText: document.getElementById('lastUpdateText'),
  kpiLowest: document.getElementById('kpiLowest'),
  kpiLowestSub: document.getElementById('kpiLowestSub'),
  kpiReset: document.getElementById('kpiReset'),
  kpiResetSub: document.getElementById('kpiResetSub'),
  kpiPools: document.getElementById('kpiPools'),
  kpiPoolsSub: document.getElementById('kpiPoolsSub'),
  creditsSection: document.getElementById('creditsSection'),
  creditsMeta: document.getElementById('creditsMeta'),
  creditsGrid: document.getElementById('creditsGrid'),
  poolsMeta: document.getElementById('poolsMeta'),
  poolsContainer: document.getElementById('poolsContainer'),
  trendMeta: document.getElementById('trendMeta'),
  clearHistoryBtn: document.getElementById('clearHistoryBtn'),
  chartWrap: document.getElementById('chartWrap'),
  chartLegend: document.getElementById('chartLegend'),
  eventsMeta: document.getElementById('eventsMeta'),
  eventsList: document.getElementById('eventsList'),
  modelsMeta: document.getElementById('modelsMeta'),
  modelsTableBody: document.getElementById('modelsTableBody'),
  diagInfo: document.getElementById('diagInfo'),
  rawPreview: document.getElementById('rawPreview'),
};

let latestData = null;
let sse = null;
let detailedMode = false;
let flashMap = new Map(); // poolId -> { kind, until }

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function healthColorVar(pct) {
  if (pct === null || pct === undefined) return 'var(--accent)';
  if (pct < 20) return 'var(--danger)';
  if (pct < 50) return 'var(--warn)';
  return 'var(--ok)';
}

function healthClass(pct) {
  if (pct === null || pct === undefined) return '';
  if (pct < 20) return 'color-danger';
  if (pct < 50) return 'color-warn';
  return 'color-ok';
}

function windowLabel(w) {
  switch (w) {
    case '5h': return '5小时滚动';
    case 'weekly': return '每周额度';
    case 'daily': return '每日额度';
    case 'monthly': return '月度额度';
    default: return '滚动额度';
  }
}

function formatCountdown(iso) {
  if (!iso) return { short: '--', clock: '' };
  const target = Date.parse(iso);
  if (!Number.isFinite(target)) return { short: '--', clock: '' };
  const diffSec = Math.max(0, Math.floor((target - Date.now()) / 1000));
  const d = Math.floor(diffSec / 86400);
  const h = Math.floor((diffSec % 86400) / 3600);
  const m = Math.floor((diffSec % 3600) / 60);
  const s = diffSec % 60;

  let short;
  if (diffSec === 0) short = '即将重置';
  else if (d > 0) short = `${d}d ${h}h ${m}m`;
  else if (h > 0) short = `${h}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
  else short = `${m}m ${String(s).padStart(2, '0')}s`;

  const dt = new Date(target);
  const clock = dt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  return { short, clock };
}

function formatDurationMs(ms) {
  if (!ms || ms <= 0) return '--';
  const totalMin = Math.round(ms / 60000);
  if (totalMin < 60) return `${totalMin}分钟`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m > 0 ? `${h}小时${m}分` : `${h}小时`;
}

function formatClock(isoOrMs) {
  if (!isoOrMs) return '--';
  const d = new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return '--';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

function formatNumber(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '--';
  return n.toLocaleString('en-US');
}

// ---------------------------------------------------------------------------
// Renderers
// ---------------------------------------------------------------------------

function renderCredits(credits) {
  const cards = [];
  if (credits?.prompt) {
    const c = credits.prompt;
    cards.push({
      name: 'Prompt Credits',
      value: formatNumber(c.available),
      sub: c.monthly ? `/ ${formatNumber(c.monthly)}` : '',
      pct: c.remainingPct,
    });
  }
  if (credits?.flow) {
    const c = credits.flow;
    cards.push({
      name: 'Flow Credits',
      value: formatNumber(c.available),
      sub: c.monthly ? `/ ${formatNumber(c.monthly)}` : '',
      pct: c.remainingPct,
    });
  }
  if (credits?.ai && credits.ai.available !== null && credits.ai.available !== undefined) {
    const c = credits.ai;
    const pct = c.total > 0 ? Math.min(100, Math.round((c.available / c.total) * 1000) / 10) : null;
    cards.push({
      name: 'AI Credits',
      value: formatNumber(c.available),
      sub: c.overageEnabled ? '超额已开启' : c.total ? `/ ${formatNumber(c.total)}` : '',
      pct,
    });
  }

  if (cards.length === 0) {
    els.creditsSection.classList.add('hidden');
    return;
  }

  els.creditsSection.classList.remove('hidden');
  els.creditsMeta.textContent = `${cards.length} 项`;
  els.creditsGrid.innerHTML = cards
    .map((card) => {
      const color = healthColorVar(card.pct);
      const barHtml =
        card.pct !== null
          ? `<div class="bar-track"><div class="bar-fill" style="width:${card.pct}%;background:${color}"></div></div>`
          : '';
      return `
        <div class="credit-card">
          <div class="credit-top">
            <span class="credit-name">${esc(card.name)}</span>
            <span class="credit-val">${esc(card.value)} <small style="font-weight:400;color:var(--text-dim)">${esc(card.sub)}</small></span>
          </div>
          ${barHtml}
        </div>
      `;
    })
    .join('');
}

function renderPools(pools) {
  if (!pools || pools.length === 0) {
    els.poolsContainer.innerHTML = `<div class="empty-state">暂未获取到模型额度数据</div>`;
    return;
  }

  const now = Date.now();
  const radius = 21;
  const circumference = 2 * Math.PI * radius;

  els.poolsMeta.textContent = `共 ${pools.length} 组`;
  els.poolsContainer.innerHTML = pools
    .map((pool) => {
      const pct = typeof pool.remainingPct === 'number' ? pool.remainingPct : null;
      const offset = pct !== null ? circumference * (1 - pct / 100) : circumference;
      const stroke = healthColorVar(pct);
      const pctText = pct !== null ? `${pct % 1 === 0 ? pct.toFixed(0) : pct.toFixed(1)}%` : '--';

      const flash = flashMap.get(pool.id);
      const flashCls = flash && flash.until > now ? (flash.kind === 'reset' ? 'flash-reset' : 'flash-drop') : '';

      const analytics = pool.analytics || {};
      let deltaHtml = '';
      if (analytics.lastDeltaPct && analytics.lastChangedAt && now - analytics.lastChangedAt < 30 * 60000) {
        const isPos = analytics.lastDeltaPct > 0;
        const sign = isPos ? '+' : '';
        deltaHtml = `<span class="delta-pill ${isPos ? 'reset' : 'drop'}">${isPos ? '▲' : '▼'} ${sign}${analytics.lastDeltaPct}%</span>`;
      }

      const cd = formatCountdown(pool.resetTime);
      const resetHtml = pool.resetTime
        ? `<span class="reset-tag mono" data-reset-iso="${esc(pool.resetTime)}">重置 <strong class="cd-val">${esc(cd.short)}</strong> · ${esc(cd.clock)}</span>`
        : `<span class="reset-tag">重置时间未知</span>`;

      let burnHtml = '';
      if (analytics.burnRatePerHour) {
        const eta = formatDurationMs(analytics.estimatedExhaustionMs);
        burnHtml = `<span class="burn-tag ${analytics.willExhaustBeforeReset ? 'risk' : ''}">约 ${analytics.burnRatePerHour}%/h · 预计可用 ${eta}${analytics.willExhaustBeforeReset ? ' (早于重置)' : ''}</span>`;
      }

      const showChips = detailedMode || (pool.models && pool.models.length > 1);
      const chipsHtml =
        showChips && pool.models?.length
          ? `<div class="model-chips">${pool.models.map((m) => `<span class="model-chip">${esc(m)}</span>`).join('')}</div>`
          : '';

      return `
        <article class="pool-card ${flashCls}" data-pool-id="${esc(pool.id)}">
          <div class="gauge-box">
            <svg class="gauge-svg" viewBox="0 0 52 52" aria-hidden="true">
              <circle class="gauge-track" cx="26" cy="26" r="${radius}"></circle>
              <circle class="gauge-progress" cx="26" cy="26" r="${radius}"
                stroke="${stroke}"
                stroke-dasharray="${circumference.toFixed(2)}"
                stroke-dashoffset="${offset.toFixed(2)}"></circle>
            </svg>
            <div class="gauge-label">${esc(pctText)}</div>
          </div>
          <div class="pool-body">
            <div class="pool-header">
              <div class="pool-title-wrap">
                <span class="pool-name" title="${esc(pool.name)}">${esc(pool.name)}</span>
                <span class="window-pill">${esc(windowLabel(pool.windowType))}</span>
              </div>
              ${deltaHtml}
            </div>
            <div class="pool-meta-row">
              ${resetHtml}
              ${burnHtml}
            </div>
            ${chipsHtml}
          </div>
        </article>
      `;
    })
    .join('');
}

function renderTrendChart(pools, series) {
  if (!series || series.length < 2 || !pools || pools.length === 0) {
    els.chartWrap.innerHTML = `<div class="empty-mini">累计 2 个采样点后自动绘制实时趋势曲线</div>`;
    els.chartLegend.innerHTML = '';
    els.trendMeta.textContent = `${series?.length || 0} 个采样点`;
    return;
  }

  const W = 420;
  const H = 112;
  const padL = 28;
  const padR = 8;
  const padT = 8;
  const padB = 18;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const minTs = series[0].ts;
  const maxTs = series[series.length - 1].ts;
  const spanTs = Math.max(1000, maxTs - minTs);

  const xOf = (ts) => padL + ((ts - minTs) / spanTs) * plotW;
  const yOf = (pct) => padT + ((100 - Math.max(0, Math.min(100, pct))) / 100) * plotH;

  const gridLines = [100, 50, 0]
    .map((v) => {
      const y = yOf(v);
      return `
        <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="var(--border)" stroke-dasharray="${v === 50 ? '3 3' : '0'}" />
        <text x="${padL - 4}" y="${y + 3}" text-anchor="end" fill="var(--text-dim)" font-size="9">${v}%</text>
      `;
    })
    .join('');

  const topPools = pools.slice(0, 6);
  const paths = topPools
    .map((pool, idx) => {
      const color = CHART_COLORS[idx % CHART_COLORS.length];
      const pts = [];
      for (const s of series) {
        const val = s.pools?.[pool.id];
        if (typeof val === 'number') {
          pts.push([xOf(s.ts), yOf(val)]);
        }
      }
      if (pts.length < 2) return '';
      const d = pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
      const last = pts[pts.length - 1];
      return `
        <path d="${d}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />
        <circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="3" fill="${color}" />
      `;
    })
    .join('');

  const startLabel = formatClock(minTs).slice(0, 5);
  const endLabel = formatClock(maxTs).slice(0, 5);

  els.trendMeta.textContent = `${series.length} 个采样点`;
  els.chartWrap.innerHTML = `
    <svg class="chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="额度变化趋势图">
      ${gridLines}
      ${paths}
      <text x="${padL}" y="${H - 3}" fill="var(--text-dim)" font-size="9">${esc(startLabel)}</text>
      <text x="${W - padR}" y="${H - 3}" text-anchor="end" fill="var(--text-dim)" font-size="9">${esc(endLabel)}</text>
    </svg>
  `;

  els.chartLegend.innerHTML = topPools
    .map((pool, idx) => {
      const color = CHART_COLORS[idx % CHART_COLORS.length];
      return `<span class="legend-item"><span class="legend-swatch" style="background:${color}"></span>${esc(pool.name)}</span>`;
    })
    .join('');
}

function renderEvents(events) {
  const list = Array.isArray(events) ? [...events].reverse().slice(0, 30) : [];
  els.eventsMeta.textContent = `${events?.length || 0} 条`;
  if (list.length === 0) {
    els.eventsList.innerHTML = `<div class="empty-mini">暂无用量变动，开始对话后将自动记录每次消耗与重置</div>`;
    return;
  }

  els.eventsList.innerHTML = list
    .map((ev) => {
      let deltaText = '';
      if (ev.kind === 'credit') {
        const sign = ev.deltaValue > 0 ? '+' : '';
        deltaText = `${formatNumber(ev.fromValue)} → ${formatNumber(ev.toValue)} (${sign}${ev.deltaValue})`;
      } else {
        const sign = ev.deltaPct > 0 ? '+' : '';
        deltaText = `${ev.fromPct}% → ${ev.toPct}% (${sign}${ev.deltaPct}%)`;
      }
      return `
        <div class="event-row">
          <div class="event-left">
            <span class="event-time mono">${esc(formatClock(ev.ts))}</span>
            <span class="event-name" title="${esc(ev.poolName)}">${esc(ev.poolName)}</span>
          </div>
          <span class="event-delta mono ${esc(ev.kind)}">${esc(deltaText)}</span>
        </div>
      `;
    })
    .join('');
}

function renderModelsTable(models) {
  const list = Array.isArray(models) ? models : [];
  els.modelsMeta.textContent = `${list.length} 个模型`;
  if (list.length === 0) {
    els.modelsTableBody.innerHTML = `<tr><td colspan="3" class="empty-mini">暂无模型列表</td></tr>`;
    return;
  }

  els.modelsTableBody.innerHTML = list
    .map((m) => {
      const pct = typeof m.remainingPct === 'number' ? `${m.remainingPct}%` : '--';
      const cd = formatCountdown(m.resetTime);
      const tags = [
        m.isRecommended ? '<span class="tag-mini">推荐</span>' : '',
        m.supportsImages ? '<span class="tag-mini">视觉</span>' : '',
      ].join('');
      return `
        <tr>
          <td>
            <div class="model-cell-name">${esc(m.label)}${tags}</div>
            <div class="model-cell-sub mono">${esc(m.id)}</div>
          </td>
          <td class="num ${healthClass(m.remainingPct)}"><strong>${esc(pct)}</strong></td>
          <td class="num" data-reset-iso="${esc(m.resetTime || '')}">
            <span class="cd-val">${esc(cd.short)}</span>
          </td>
        </tr>
      `;
    })
    .join('');
}

function renderDiagnostics(data) {
  els.diagInfo.innerHTML = `
    <div>数据源: <strong>${esc(data.source || '--')}</strong></div>
    <div>端口: <strong class="mono">${esc(data.env?.sidecarPort ?? '--')}</strong></div>
    <div>LS 地址注入: <strong>${data.env?.hasLsAddress ? '是' : '否'}</strong></div>
    <div>CSRF 注入: <strong>${data.env?.hasCsrfToken ? '是' : '否'}</strong></div>
    <div>上次轮询: <strong class="mono">${esc(formatClock(data.lastPollAt))}</strong></div>
    <div>已运行: <strong class="mono">${esc(data.uptimeSec ?? 0)}s</strong></div>
  `;
  els.rawPreview.textContent = data.rawPreview
    ? JSON.stringify(data.rawPreview, null, 2)
    : data.error || '暂无原始数据';
}

function renderAll(data) {
  if (!data) return;
  latestData = data;

  // Header status
  els.statusDot.className = `status-dot ${data.connected ? 'online' : 'offline'}`;
  const sec = Math.round((data.pollIntervalMs || 10000) / 1000);
  els.statusText.textContent = data.connected
    ? `实时推送中 · 每 ${sec}s 同步`
    : '等待 Antigravity 连接';

  if (String(els.pollSelect.value) !== String(data.pollIntervalMs)) {
    els.pollSelect.value = String(data.pollIntervalMs || 10000);
  }

  // Desktop widget controls
  if (data.widget?.supported) {
    els.widgetBtn.classList.remove('hidden');
    els.widgetAutoWrap.classList.remove('hidden');
    els.widgetBtn.classList.toggle('active', Boolean(data.widget.running));
    els.widgetBtn.textContent = data.widget.running ? '浮窗开' : '桌面浮窗';
    els.widgetAutoCheck.checked = Boolean(data.widget.autoStart);
  } else {
    els.widgetBtn.classList.add('hidden');
    els.widgetAutoWrap.classList.add('hidden');
  }

  // Error banner
  if (data.error) {
    els.banner.textContent = data.error;
    els.banner.classList.remove('hidden');
    els.banner.classList.toggle('error', !data.connected);
  } else {
    els.banner.classList.add('hidden');
  }

  const snap = data.snapshot;
  els.lastUpdateText.textContent = data.lastSuccessAt
    ? `更新于 ${formatClock(data.lastSuccessAt)}`
    : '尚未同步';

  if (snap) {
    els.planBadge.textContent = snap.account?.planName || 'Antigravity';
    els.accountEmail.textContent = snap.account?.email || snap.account?.name || '已登录会话';

    // KPIs
    const low = snap.summary?.lowestRemainingPct;
    els.kpiLowest.textContent = low !== null && low !== undefined ? `${low}%` : '--';
    els.kpiLowest.className = `kpi-value ${healthClass(low)}`;
    const crit = snap.summary?.criticalCount || 0;
    const warn = snap.summary?.warningCount || 0;
    els.kpiLowestSub.textContent =
      crit > 0 ? `${crit} 组低于 15%` : warn > 0 ? `${warn} 组低于 30%` : '额度充裕';

    const nextCd = formatCountdown(snap.summary?.nextResetTime);
    els.kpiReset.textContent = nextCd.short;
    els.kpiReset.dataset.resetIso = snap.summary?.nextResetTime || '';
    els.kpiResetSub.textContent = nextCd.clock ? `预计 ${nextCd.clock}` : '全部满额';

    els.kpiPools.textContent = `${snap.summary?.totalPools ?? 0} 组`;
    els.kpiPoolsSub.textContent = `${snap.summary?.totalModels ?? 0} 个可用模型`;

    renderCredits(snap.credits);
    renderPools(snap.pools);
    renderTrendChart(snap.pools, data.history?.series || []);
    renderEvents(data.history?.events || []);
    renderModelsTable(snap.models);
  }

  renderDiagnostics(data);
}

// ---------------------------------------------------------------------------
// Live 1s countdown ticker
// ---------------------------------------------------------------------------

function tickCountdowns() {
  document.querySelectorAll('[data-reset-iso]').forEach((node) => {
    const iso = node.dataset.resetIso;
    if (!iso) return;
    const cd = formatCountdown(iso);
    const valNode = node.querySelector('.cd-val') || node;
    valNode.textContent = cd.short;
  });
}

setInterval(tickCountdowns, 1000);

// ---------------------------------------------------------------------------
// SSE & Interactions
// ---------------------------------------------------------------------------

function apiUrl(relPath) {
  const qs = window.location.search || '';
  return `${relPath}${qs}`;
}

function connectSse() {
  if (sse) sse.close();
  sse = new EventSource(apiUrl('./api/events'));

  sse.addEventListener('snapshot', (ev) => {
    try {
      renderAll(JSON.parse(ev.data));
    } catch {
      // ignore malformed event
    }
  });

  sse.addEventListener('delta', (ev) => {
    try {
      const payload = JSON.parse(ev.data);
      const until = Date.now() + 4500;
      for (const item of payload.events || []) {
        if (item.poolId) {
          flashMap.set(item.poolId, { kind: item.kind, until });
        }
      }
      if (latestData) renderPools(latestData.snapshot?.pools || []);
    } catch {
      // ignore
    }
  });

  sse.onerror = () => {
    els.statusDot.className = 'status-dot';
    els.statusText.textContent = '连接断开，正在重连...';
  };
}

async function fetchInitial() {
  try {
    const res = await fetch(apiUrl('./api/quota'), { cache: 'no-store' });
    if (res.ok) renderAll(await res.json());
  } catch {
    // wait for SSE
  }
}

els.refreshBtn.addEventListener('click', async () => {
  els.refreshBtn.classList.add('spinning');
  try {
    const res = await fetch(apiUrl('./api/refresh'), { method: 'POST' });
    if (res.ok) renderAll(await res.json());
  } finally {
    setTimeout(() => els.refreshBtn.classList.remove('spinning'), 350);
  }
});

els.pollSelect.addEventListener('change', async () => {
  const pollIntervalMs = Number(els.pollSelect.value);
  const res = await fetch(apiUrl('./api/config'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pollIntervalMs }),
  });
  if (res.ok) renderAll(await res.json());
});

els.clearHistoryBtn.addEventListener('click', async () => {
  const res = await fetch(apiUrl('./api/config'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'clearHistory' }),
  });
  if (res.ok) renderAll(await res.json());
});

els.widgetBtn.addEventListener('click', async () => {
  const res = await fetch(apiUrl('./api/widget'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'toggle' }),
  });
  if (res.ok) renderAll(await res.json());
});

els.widgetAutoCheck.addEventListener('change', async () => {
  const res = await fetch(apiUrl('./api/widget'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ autoStart: els.widgetAutoCheck.checked }),
  });
  if (res.ok) renderAll(await res.json());
});

function applyViewMode() {
  els.app.classList.toggle('compact', !detailedMode);
  els.viewModeBtn.classList.toggle('active', detailedMode);
  els.viewModeBtn.textContent = detailedMode ? '简洁' : '详细';
  if (latestData?.snapshot?.pools) {
    renderPools(latestData.snapshot.pools);
  }
}

els.viewModeBtn.addEventListener('click', () => {
  detailedMode = !detailedMode;
  applyViewMode();
});

els.themeBtn.addEventListener('click', () => {
  const current = document.documentElement.getAttribute('data-theme');
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const next = current ? (current === 'dark' ? 'light' : 'dark') : prefersDark ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
});

applyViewMode();
fetchInitial();
connectSse();
