import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawn } from 'node:child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, 'public');

const PORT = Number(
  process.env.ANTIGRAVITY_SIDECAR_WEB_PORT ||
    process.env.SIDECAR_WEB_PORT ||
    process.env.SIDECAR_PORT ||
    process.env.PORT ||
    3899
);
const HOST = '127.0.0.1';
const DATA_DIR =
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
  process.env.PLUGIN_DATA ||
  path.join(__dirname, '.data');
const HISTORY_FILE = path.join(DATA_DIR, 'quota-history.json');
const WIDGET_SETTINGS_FILE = path.join(DATA_DIR, 'widget-settings.json');
const WIDGET_SCRIPT = path.join(__dirname, 'desktop-widget.ps1');

const ALLOWED_POLL_MS = new Set([5000, 10000, 30000, 60000]);
const DEFAULT_POLL_MS = Number(process.env.QUOTA_MONITOR_POLL_MS) || 10000;
const MAX_SERIES_POINTS = 360;
const MAX_CHANGE_EVENTS = 120;
const FLAT_SAMPLE_INTERVAL_MS = 120000; // record heartbeat sample every 2 min even if unchanged

const state = {
  startedAt: Date.now(),
  pollIntervalMs: ALLOWED_POLL_MS.has(DEFAULT_POLL_MS) ? DEFAULT_POLL_MS : 10000,
  lastPollAt: null,
  lastSuccessAt: null,
  source: 'initializing',
  preferredProtocol: null,
  consecutiveFailures: 0,
  lastWarning: null,
  connected: false,
  error: null,
  snapshot: null,
  rawPreview: null,
  history: {
    series: [],
    events: [],
  },
  poolBaseline: new Map(), // poolId -> { pct, ts } since start or reset
  poolLastDistinct: new Map(), // poolId -> { prevPct, currPct, deltaPct, changedAt }
  inFlight: false,
  widgetAutoStart: true,
};

let widgetChild = null;
const sseClients = new Set();
let pollTimer = null;

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

function ensureDataDir() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  } catch {
    // ignore if unavailable
  }
}

function loadHistory() {
  try {
    if (!fs.existsSync(HISTORY_FILE)) return;
    const parsed = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    if (Array.isArray(parsed.series)) {
      state.history.series = parsed.series.slice(-MAX_SERIES_POINTS);
    }
    if (Array.isArray(parsed.events)) {
      state.history.events = parsed.events.slice(-MAX_CHANGE_EVENTS);
    }
  } catch {
    state.history = { series: [], events: [] };
  }
}

function saveHistory() {
  try {
    ensureDataDir();
    const tmp = `${HISTORY_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state.history), 'utf8');
    fs.renameSync(tmp, HISTORY_FILE);
  } catch {
    // non-fatal
  }
}

function loadWidgetSettings() {
  try {
    if (!fs.existsSync(WIDGET_SETTINGS_FILE)) return;
    const parsed = JSON.parse(fs.readFileSync(WIDGET_SETTINGS_FILE, 'utf8'));
    if (typeof parsed.autoStart === 'boolean') {
      state.widgetAutoStart = parsed.autoStart;
    }
  } catch {
    // ignore
  }
}

function saveWidgetSettings() {
  try {
    ensureDataDir();
    fs.writeFileSync(
      WIDGET_SETTINGS_FILE,
      JSON.stringify({ autoStart: state.widgetAutoStart }, null, 2),
      'utf8'
    );
  } catch {
    // non-fatal
  }
}

function isWidgetRunning() {
  return Boolean(widgetChild && !widgetChild.killed && widgetChild.exitCode === null);
}

function getWidgetStatus() {
  return {
    supported: process.platform === 'win32' && fs.existsSync(WIDGET_SCRIPT),
    running: isWidgetRunning(),
    pid: isWidgetRunning() ? widgetChild.pid : null,
    autoStart: state.widgetAutoStart,
  };
}

function spawnWidget() {
  if (process.platform !== 'win32' || !fs.existsSync(WIDGET_SCRIPT)) {
    return getWidgetStatus();
  }
  if (isWidgetRunning()) {
    return getWidgetStatus();
  }
  const psExe = path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  );
  const child = spawn(
    fs.existsSync(psExe) ? psExe : 'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-ExecutionPolicy',
      'Bypass',
      '-STA',
      '-File',
      WIDGET_SCRIPT,
      '-ApiBase',
      `http://${HOST}:${PORT}`,
      '-DataDir',
      DATA_DIR,
      '-ParentPid',
      String(process.pid),
    ],
    {
      cwd: __dirname,
      windowsHide: true,
      stdio: 'ignore',
    }
  );
  widgetChild = child;
  child.on('exit', () => {
    if (widgetChild === child) {
      widgetChild = null;
      broadcastSse('snapshot', buildClientPayload());
    }
  });
  child.on('error', () => {
    if (widgetChild === child) {
      widgetChild = null;
      broadcastSse('snapshot', buildClientPayload());
    }
  });
  broadcastSse('snapshot', buildClientPayload());
  return getWidgetStatus();
}

function stopWidget() {
  if (isWidgetRunning()) {
    try {
      widgetChild.kill();
    } catch {
      // ignore
    }
    widgetChild = null;
    broadcastSse('snapshot', buildClientPayload());
  }
  return getWidgetStatus();
}

// ---------------------------------------------------------------------------
// Helpers & Normalizers
// ---------------------------------------------------------------------------

function round1(n) {
  return Math.round(n * 10) / 10;
}

function clampPct(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  return round1(Math.max(0, Math.min(100, n)));
}

function parsePctFromObject(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (typeof obj.remainingFraction === 'number') return clampPct(obj.remainingFraction * 100);
  if (typeof obj.remaining_fraction === 'number') return clampPct(obj.remaining_fraction * 100);
  if (typeof obj.remainingPercent === 'number') return clampPct(obj.remainingPercent);
  if (typeof obj.remaining_percent === 'number') return clampPct(obj.remaining_percent);
  if (typeof obj.remainingPercentage === 'number') return clampPct(obj.remainingPercentage);
  if (typeof obj.usedFraction === 'number') return clampPct((1 - obj.usedFraction) * 100);
  if (typeof obj.usedPercent === 'number') return clampPct(100 - obj.usedPercent);
  if (
    typeof obj.remaining === 'number' &&
    typeof obj.limit === 'number' &&
    obj.limit > 0
  ) {
    return clampPct((obj.remaining / obj.limit) * 100);
  }
  if (
    typeof obj.available === 'number' &&
    typeof obj.total === 'number' &&
    obj.total > 0
  ) {
    return clampPct((obj.available / obj.total) * 100);
  }
  return null;
}

function parseResetTime(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const raw =
    obj.resetTime ||
    obj.reset_time ||
    obj.nextResetTime ||
    obj.next_reset_time ||
    obj.resetsAt ||
    obj.resets_at ||
    null;
  if (!raw) return null;
  if (typeof raw === 'number') {
    const ms = raw > 1e12 ? raw : raw * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof raw === 'string') {
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof raw === 'object' && typeof raw.seconds !== 'undefined') {
    const ms = Number(raw.seconds) * 1000 + Math.floor(Number(raw.nanos || 0) / 1e6);
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

function inferWindowType(labelOrKey, resetTimeIso, nowMs) {
  const s = String(labelOrKey || '').toLowerCase();
  if (s.includes('5h') || s.includes('5-hour') || s.includes('five_hour') || s.includes('fivehour') || s.includes('5 hour')) {
    return '5h';
  }
  if (s.includes('week') || s.includes('7d') || s.includes('weekly')) {
    return 'weekly';
  }
  if (s.includes('month') || s.includes('30d')) {
    return 'monthly';
  }
  if (s.includes('day') || s.includes('24h') || s.includes('daily')) {
    return 'daily';
  }
  if (resetTimeIso) {
    const diffH = (Date.parse(resetTimeIso) - nowMs) / 3600000;
    if (diffH > 0 && diffH <= 5.5) return '5h';
    if (diffH > 5.5 && diffH <= 25) return 'daily';
    if (diffH > 25 && diffH <= 180) return 'weekly';
    if (diffH > 180) return 'monthly';
  }
  return 'rolling';
}

function inferModelFamily(label, modelId) {
  const s = `${label || ''} ${modelId || ''}`.toLowerCase();
  if (s.includes('neon')) return 'Gemini 4 Neon';
  if (s.includes('carbon')) return 'Gemini 4 Carbon';
  if (s.includes('hydrogen')) return 'Gemini 4 Hydrogen';
  if (s.includes('orchestrator')) return 'Orchestrator';
  if (s.includes('claude')) return 'Claude';
  if (s.includes('gpt') || s.includes('openai') || s.includes('o1') || s.includes('o3') || s.includes('o4')) return 'OpenAI / GPT';
  if (s.includes('gemini') && s.includes('flash')) return 'Gemini Flash';
  if (s.includes('gemini') && s.includes('pro')) return 'Gemini Pro';
  if (s.includes('gemini')) return 'Gemini';
  return label || modelId || 'Model Quota';
}

function formatTierName(tierRaw, planName) {
  if (planName && String(planName).trim()) return String(planName).trim();
  const t = String(tierRaw || '').toUpperCase();
  if (!t) return 'Unknown Plan';
  if (t.includes('ULTRA') || t.includes('ULTIMATE')) return 'Google AI Ultra';
  if (t.includes('TEAM_PREMIUM')) return 'Team Premium';
  if (t.includes('TEAM_STANDARD') || t.includes('TEAMS')) return 'Team';
  if (t.includes('ENTERPRISE')) return 'Gemini Enterprise';
  if (t.includes('PAYG') || t.includes('PAY_AS_YOU_GO')) return 'Pay-As-You-Go';
  if (t.includes('PRO')) return 'Google AI Pro';
  if (t.includes('PLUS')) return 'Google AI Plus';
  if (t.includes('FREE') || t.includes('STARTER')) return 'Free / Starter';
  return tierRaw;
}

function extractCreditBlock(available, monthly) {
  const av = typeof available === 'number' && Number.isFinite(available) ? available : null;
  const mo = typeof monthly === 'number' && Number.isFinite(monthly) && monthly > 0 ? monthly : null;
  if (av === null && mo === null) return null;
  return {
    available: av,
    monthly: mo,
    used: av !== null && mo !== null ? Math.max(0, mo - av) : null,
    remainingPct: av !== null && mo !== null ? clampPct((av / mo) * 100) : null,
  };
}

function extractModelsFromPayload(payload, nowMs) {
  const userStatus = payload?.userStatus || payload?.user_status || payload || {};
  const rawModels = [];

  const configSources = [
    userStatus?.cascadeModelConfigData?.clientModelConfigs,
    userStatus?.cascade_model_config_data?.client_model_configs,
    userStatus?.clientModelConfigs,
    userStatus?.modelConfigs,
    payload?.clientModelConfigs,
    payload?.commandModelConfigs,
  ];

  for (const list of configSources) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const label = item.label || item.displayName || item.name || item.modelOrAlias?.model || item.modelOrAlias?.alias || 'Unknown Model';
      const modelId =
        item.modelOrAlias?.model ||
        item.modelOrAlias?.alias ||
        item.modelId ||
        item.id ||
        label;
      const quotaInfo = item.quotaInfo || item.quota_info || item.quota || null;
      const quotaGroup =
        item.quotaGroup ||
        item.quota_group ||
        quotaInfo?.quotaGroup ||
        quotaInfo?.quota_group ||
        item.tagTitle ||
        null;

      // Support single quotaInfo OR nested buckets (e.g. fiveHour + weekly)
      const buckets = [];
      if (quotaInfo && typeof quotaInfo === 'object') {
        const directPct = parsePctFromObject(quotaInfo);
        const directReset = parseResetTime(quotaInfo);
        if (directPct !== null || directReset !== null) {
          buckets.push({
            bucketKey: 'primary',
            windowType: inferWindowType(quotaInfo.windowType || quotaGroup || '', directReset, nowMs),
            remainingPct: directPct,
            resetTime: directReset,
          });
        }
        const namedBuckets = [
          ['fiveHour', quotaInfo.fiveHour || quotaInfo.fiveHourQuota || quotaInfo.five_hour],
          ['weekly', quotaInfo.weekly || quotaInfo.weeklyQuota || quotaInfo.weekly_quota],
          ['daily', quotaInfo.daily || quotaInfo.dailyQuota],
        ];
        for (const [bName, bObj] of namedBuckets) {
          if (!bObj || typeof bObj !== 'object') continue;
          const pct = parsePctFromObject(bObj);
          const reset = parseResetTime(bObj);
          if (pct !== null || reset !== null) {
            buckets.push({
              bucketKey: bName,
              windowType: inferWindowType(bName, reset, nowMs),
              remainingPct: pct,
              resetTime: reset,
            });
          }
        }
        if (Array.isArray(quotaInfo.buckets)) {
          for (const b of quotaInfo.buckets) {
            const pct = parsePctFromObject(b);
            const reset = parseResetTime(b);
            if (pct !== null || reset !== null) {
              buckets.push({
                bucketKey: b.name || b.type || 'bucket',
                windowType: inferWindowType(b.name || b.type || '', reset, nowMs),
                remainingPct: pct,
                resetTime: reset,
              });
            }
          }
        }
      }

      const primaryBucket = buckets[0] || {
        bucketKey: 'primary',
        windowType: 'rolling',
        remainingPct: null,
        resetTime: null,
      };

      rawModels.push({
        id: String(modelId),
        label: String(label),
        family: inferModelFamily(label, modelId),
        quotaGroup: quotaGroup ? String(quotaGroup) : null,
        isRecommended: Boolean(item.isRecommended || item.is_recommended),
        supportsImages: Boolean(item.supportsImages || item.supports_images),
        isPremium: Boolean(item.isPremium || item.is_premium),
        remainingPct: primaryBucket.remainingPct,
        resetTime: primaryBucket.resetTime,
        windowType: primaryBucket.windowType,
        buckets,
      });
    }
  }

  // Also check explicit top-level quotaGroups / quotaSummary / modelQuotas arrays
  const groupLists = [
    userStatus?.quotaGroups,
    userStatus?.quota_groups,
    userStatus?.quotaSummary?.groups,
    userStatus?.modelQuotas,
    payload?.quotaGroups,
  ];
  const explicitPools = [];
  for (const glist of groupLists) {
    if (!Array.isArray(glist)) continue;
    for (const g of glist) {
      if (!g || typeof g !== 'object') continue;
      const pct = parsePctFromObject(g) ?? parsePctFromObject(g.quotaInfo);
      const reset = parseResetTime(g) ?? parseResetTime(g.quotaInfo);
      if (pct === null && reset === null) continue;
      explicitPools.push({
        id: String(g.id || g.groupId || g.name || `group-${explicitPools.length}`),
        name: String(g.displayName || g.label || g.name || g.id || 'Quota Group'),
        remainingPct: pct,
        resetTime: reset,
        windowType: inferWindowType(g.windowType || g.name || g.label || '', reset, nowMs),
        models: Array.isArray(g.models) ? g.models.map((m) => (typeof m === 'string' ? m : m.label || m.name || m.id)) : [],
      });
    }
  }

  // Deduplicate models by id + label
  const deduped = [];
  const seen = new Set();
  for (const m of rawModels) {
    const key = `${m.id}::${m.label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(m);
  }

  return { models: deduped, explicitPools };
}

function buildPools(models, explicitPools, nowMs) {
  if (explicitPools.length > 0 && models.every((m) => m.remainingPct === null)) {
    return explicitPools.map((p) => ({
      ...p,
      modelCount: p.models.length,
    }));
  }

  // Expand models that have multiple buckets (e.g. 5h + weekly)
  const entries = [];
  for (const m of models) {
    if (m.buckets && m.buckets.length > 1) {
      for (const b of m.buckets) {
        entries.push({
          ...m,
          remainingPct: b.remainingPct,
          resetTime: b.resetTime,
          windowType: b.windowType,
          bucketKey: b.bucketKey,
        });
      }
    } else if (m.remainingPct !== null || m.resetTime !== null) {
      entries.push({ ...m, bucketKey: 'primary' });
    }
  }

  // Group models sharing the same quotaGroup, or same (broadFamily + windowType + resetTime bucket + remainingPct)
  const poolMap = new Map();
  for (const e of entries) {
    const broadFamily = e.label.toLowerCase().includes('claude') || e.label.toLowerCase().includes('gpt')
      ? 'Claude / Partner'
      : e.label.toLowerCase().includes('gemini')
        ? 'Gemini'
        : e.family;

    const resetBucket = e.resetTime ? Math.round(Date.parse(e.resetTime) / 120000) : 'noreset';
    const clusterKey = e.quotaGroup
      ? `qg:${e.quotaGroup}:${e.bucketKey}`
      : `auto:${e.windowType}:${resetBucket}:${e.remainingPct ?? 'null'}:${broadFamily}`;

    let pool = poolMap.get(clusterKey);
    if (!pool) {
      pool = {
        quotaGroup: e.quotaGroup || null,
        bucketKey: e.bucketKey,
        name: e.quotaGroup || broadFamily,
        windowType: e.windowType,
        remainingPct: e.remainingPct,
        resetTime: e.resetTime,
        models: [],
        modelIds: [],
        isRecommended: false,
      };
      poolMap.set(clusterKey, pool);
    }
    pool.models.push(e.label);
    pool.modelIds.push(e.id);
    if (e.isRecommended) pool.isRecommended = true;
    // Use lowest remainingPct if grouped by quotaGroup
    if (
      e.remainingPct !== null &&
      (pool.remainingPct === null || e.remainingPct < pool.remainingPct)
    ) {
      pool.remainingPct = e.remainingPct;
    }
    if (!pool.resetTime && e.resetTime) {
      pool.resetTime = e.resetTime;
    }
  }

  // Polish pool display names and assign stable IDs independent of remainingPct / resetTime
  const pools = [];
  for (const p of poolMap.values()) {
    let displayName = p.name;
    if (p.models.length === 1) {
      displayName = p.models[0];
    } else if (displayName === 'Gemini') {
      const lower = p.models.map((x) => x.toLowerCase());
      const allFlash = lower.every((x) => x.includes('flash') || x.includes('hydrogen'));
      const allPro = lower.every((x) => x.includes('pro') || x.includes('neon') || x.includes('carbon'));
      if (allFlash) displayName = 'Gemini Flash / Hydrogen 额度池';
      else if (allPro) displayName = 'Gemini Pro / 旗舰额度池';
      else displayName = 'Gemini 模型额度池';
    } else if (displayName === 'Claude / Partner') {
      displayName = 'Claude / 第三方模型额度池';
    }

    const windowType = p.windowType || inferWindowType(displayName, p.resetTime, nowMs);
    const stableId = p.quotaGroup
      ? `qg:${p.quotaGroup}:${p.bucketKey}`
      : `pool:${windowType}:${[...p.modelIds].sort().join('+')}`;

    pools.push({
      id: stableId,
      name: displayName,
      windowType,
      remainingPct: p.remainingPct,
      resetTime: p.resetTime,
      models: p.models,
      modelCount: p.models.length,
      isRecommended: p.isRecommended,
    });
  }

  // Merge any explicit pools that aren't already represented
  for (const ep of explicitPools) {
    if (!pools.some((p) => p.id === ep.id || p.name === ep.name)) {
      pools.push({ ...ep, modelCount: ep.models.length });
    }
  }

  // Sort: lowest remaining % first, then recommended, then alphabetical
  pools.sort((a, b) => {
    const pa = a.remainingPct ?? 101;
    const pb = b.remainingPct ?? 101;
    if (pa !== pb) return pa - pb;
    if (a.isRecommended !== b.isRecommended) return a.isRecommended ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return pools;
}

function normalizeUserStatus(payload, sourceName) {
  const nowMs = Date.now();
  const userStatus = payload?.userStatus || payload?.user_status || payload || {};
  const planStatus = userStatus?.planStatus || userStatus?.plan_status || {};
  const planInfo = planStatus?.planInfo || planStatus?.plan_info || userStatus?.planInfo || {};
  const userTier = userStatus?.userTier || userStatus?.user_tier || {};

  const planName = formatTierName(
    planInfo.teamsTier || planInfo.teams_tier || userTier.id || userTier.tier,
    planInfo.planName || planInfo.plan_name || userTier.name
  );

  const promptCredits = extractCreditBlock(
    planStatus.availablePromptCredits ?? planStatus.available_prompt_credits,
    planInfo.monthlyPromptCredits ?? planInfo.monthly_prompt_credits
  );
  const flowCredits = extractCreditBlock(
    planStatus.availableFlowCredits ?? planStatus.available_flow_credits,
    planInfo.monthlyFlowCredits ?? planInfo.monthly_flow_credits
  );

  // Adaptive AI Credits extraction
  const aiCreditsRaw =
    planStatus.availableCredits ??
    planStatus.aiCredits ??
    planStatus.creditBalance ??
    userStatus.aiCredits ??
    userStatus.availableCredits ??
    null;
  let aiCredits = null;
  if (typeof aiCreditsRaw === 'number' && Number.isFinite(aiCreditsRaw)) {
    aiCredits = { available: aiCreditsRaw, overageEnabled: Boolean(planStatus.overageEnabled || planInfo.canBuyMoreCredits) };
  } else if (aiCreditsRaw && typeof aiCreditsRaw === 'object') {
    aiCredits = {
      available: aiCreditsRaw.available ?? aiCreditsRaw.balance ?? aiCreditsRaw.remaining ?? null,
      total: aiCreditsRaw.total ?? aiCreditsRaw.limit ?? null,
      overageEnabled: Boolean(aiCreditsRaw.overageEnabled ?? aiCreditsRaw.enabled ?? planStatus.overageEnabled),
    };
  }

  const { models, explicitPools } = extractModelsFromPayload(payload, nowMs);
  const pools = buildPools(models, explicitPools, nowMs);

  const validPcts = pools
    .map((p) => p.remainingPct)
    .filter((v) => typeof v === 'number' && Number.isFinite(v));

  const lowestRemainingPct = validPcts.length ? Math.min(...validPcts) : null;
  const averageRemainingPct = validPcts.length
    ? round1(validPcts.reduce((a, b) => a + b, 0) / validPcts.length)
    : null;

  const upcomingResets = pools
    .filter((p) => p.resetTime && (p.remainingPct === null || p.remainingPct < 100))
    .map((p) => Date.parse(p.resetTime))
    .filter((ms) => Number.isFinite(ms) && ms > nowMs)
    .sort((a, b) => a - b);

  const allResets = pools
    .filter((p) => p.resetTime)
    .map((p) => Date.parse(p.resetTime))
    .filter((ms) => Number.isFinite(ms) && ms > nowMs)
    .sort((a, b) => a - b);

  const nextResetTime = upcomingResets[0]
    ? new Date(upcomingResets[0]).toISOString()
    : allResets[0]
      ? new Date(allResets[0]).toISOString()
      : null;

  return {
    timestamp: new Date(nowMs).toISOString(),
    timestampMs: nowMs,
    source: sourceName,
    account: {
      name: userStatus.name || null,
      email: userStatus.email || null,
      planName,
      teamsTier: planInfo.teamsTier || userTier.id || null,
      canBuyMoreCredits: Boolean(planInfo.canBuyMoreCredits),
      overageEnabled: Boolean(planStatus.overageEnabled || planStatus.enableAiCreditOverages),
    },
    credits: {
      prompt: promptCredits,
      flow: flowCredits,
      ai: aiCredits,
    },
    summary: {
      lowestRemainingPct,
      averageRemainingPct,
      totalPools: pools.length,
      totalModels: models.length,
      warningCount: pools.filter((p) => p.remainingPct !== null && p.remainingPct < 30 && p.remainingPct >= 15).length,
      criticalCount: pools.filter((p) => p.remainingPct !== null && p.remainingPct < 15).length,
      nextResetTime,
    },
    pools,
    models,
  };
}

// ---------------------------------------------------------------------------
// Delta, Burn Rate & History Analytics
// ---------------------------------------------------------------------------

function computeBurnRate(poolId, currentPct, nowMs) {
  if (currentPct === null) return { burnRatePerHour: null, estimatedExhaustionMs: null };
  // Walk backwards through series until we hit a reset (jump up > 5%) or > 3 hours ago
  const series = state.history.series;
  let anchor = null;
  for (let i = series.length - 1; i >= 0; i--) {
    const pt = series[i];
    const v = pt.pools?.[poolId];
    if (typeof v !== 'number') continue;
    if (nowMs - pt.ts > 3 * 3600000) break;
    if (anchor && v < anchor.pct - 5) {
      // crossed a reset going backwards
      break;
    }
    anchor = { ts: pt.ts, pct: v };
  }
  if (!anchor) return { burnRatePerHour: null, estimatedExhaustionMs: null };
  const dtHours = (nowMs - anchor.ts) / 3600000;
  const dropped = anchor.pct - currentPct;
  if (dtHours < 1 / 60 || dropped <= 0.4) {
    return { burnRatePerHour: null, estimatedExhaustionMs: null };
  }
  const rate = round1(dropped / dtHours);
  const etaMs = rate > 0 ? Math.round((currentPct / rate) * 3600000) : null;
  return { burnRatePerHour: rate, estimatedExhaustionMs: etaMs };
}

function recordAnalytics(snapshot) {
  const nowMs = snapshot.timestampMs;
  const prevSnapshot = state.snapshot;
  const newEvents = [];
  let anyChanged = false;

  const poolSnapshotMap = {};
  for (const pool of snapshot.pools) {
    if (pool.remainingPct !== null) {
      poolSnapshotMap[pool.id] = pool.remainingPct;
    }

    if (!state.poolBaseline.has(pool.id) && pool.remainingPct !== null) {
      state.poolBaseline.set(pool.id, { pct: pool.remainingPct, ts: nowMs });
    }

    const prevPool = prevSnapshot?.pools?.find((p) => p.id === pool.id);
    if (
      prevPool &&
      prevPool.remainingPct !== null &&
      pool.remainingPct !== null &&
      Math.abs(pool.remainingPct - prevPool.remainingPct) >= 0.1
    ) {
      const deltaPct = round1(pool.remainingPct - prevPool.remainingPct);
      anyChanged = true;
      const isReset = deltaPct > 5;
      if (isReset) {
        state.poolBaseline.set(pool.id, { pct: pool.remainingPct, ts: nowMs });
      }
      state.poolLastDistinct.set(pool.id, {
        prevPct: prevPool.remainingPct,
        currPct: pool.remainingPct,
        deltaPct,
        changedAt: nowMs,
      });
      newEvents.push({
        id: `${nowMs}-${pool.id}`,
        ts: nowMs,
        time: new Date(nowMs).toISOString(),
        kind: isReset ? 'reset' : 'drop',
        poolId: pool.id,
        poolName: pool.name,
        fromPct: prevPool.remainingPct,
        toPct: pool.remainingPct,
        deltaPct,
      });
    }

    const lastDistinct = state.poolLastDistinct.get(pool.id);
    const baseline = state.poolBaseline.get(pool.id);
    const { burnRatePerHour, estimatedExhaustionMs } = computeBurnRate(
      pool.id,
      pool.remainingPct,
      nowMs
    );

    pool.analytics = {
      lastDeltaPct: lastDistinct ? lastDistinct.deltaPct : 0,
      lastChangedAt: lastDistinct ? lastDistinct.changedAt : null,
      sessionDeltaPct:
        baseline && pool.remainingPct !== null ? round1(pool.remainingPct - baseline.pct) : 0,
      burnRatePerHour,
      estimatedExhaustionMs,
      willExhaustBeforeReset: Boolean(
        estimatedExhaustionMs &&
          pool.resetTime &&
          nowMs + estimatedExhaustionMs < Date.parse(pool.resetTime)
      ),
    };
  }

  // Detect credit changes too
  const prevPrompt = prevSnapshot?.credits?.prompt?.available;
  const currPrompt = snapshot.credits?.prompt?.available;
  if (typeof prevPrompt === 'number' && typeof currPrompt === 'number' && prevPrompt !== currPrompt) {
    anyChanged = true;
    newEvents.push({
      id: `${nowMs}-prompt-credits`,
      ts: nowMs,
      time: new Date(nowMs).toISOString(),
      kind: 'credit',
      poolId: 'credits:prompt',
      poolName: 'Prompt Credits',
      fromValue: prevPrompt,
      toValue: currPrompt,
      deltaValue: currPrompt - prevPrompt,
    });
  }

  const prevFlow = prevSnapshot?.credits?.flow?.available;
  const currFlow = snapshot.credits?.flow?.available;
  if (typeof prevFlow === 'number' && typeof currFlow === 'number' && prevFlow !== currFlow) {
    anyChanged = true;
    newEvents.push({
      id: `${nowMs}-flow-credits`,
      ts: nowMs,
      time: new Date(nowMs).toISOString(),
      kind: 'credit',
      poolId: 'credits:flow',
      poolName: 'Flow Credits',
      fromValue: prevFlow,
      toValue: currFlow,
      deltaValue: currFlow - prevFlow,
    });
  }

  const lastSeriesPoint = state.history.series[state.history.series.length - 1];
  const shouldAppendSeries =
    !lastSeriesPoint ||
    anyChanged ||
    nowMs - lastSeriesPoint.ts >= FLAT_SAMPLE_INTERVAL_MS;

  if (shouldAppendSeries && Object.keys(poolSnapshotMap).length > 0) {
    state.history.series.push({
      ts: nowMs,
      pools: poolSnapshotMap,
    });
    if (state.history.series.length > MAX_SERIES_POINTS) {
      state.history.series = state.history.series.slice(-MAX_SERIES_POINTS);
    }
  }

  if (newEvents.length > 0) {
    state.history.events.push(...newEvents);
    if (state.history.events.length > MAX_CHANGE_EVENTS) {
      state.history.events = state.history.events.slice(-MAX_CHANGE_EVENTS);
    }
  }

  if (shouldAppendSeries || newEvents.length > 0) {
    saveHistory();
  }

  return newEvents;
}

// ---------------------------------------------------------------------------
// Collectors (Sanctioned Env RPC + Official agy CLI Fallback)
// ---------------------------------------------------------------------------

function postConnectRpc(protocol, address, methodPath, csrfToken, bodyObj = {}, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const cleanAddr = address.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    const [hostname, portStr] = cleanAddr.split(':');
    const port = Number(portStr) || (protocol === 'https' ? 443 : 80);
    const body = JSON.stringify(bodyObj);

    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      'Connect-Protocol-Version': '1',
    };
    if (csrfToken) {
      headers['x-codeium-csrf-token'] = csrfToken;
      headers['x-antigravity-csrf-token'] = csrfToken;
    }

    const client = protocol === 'https' ? https : http;
    const isLoopback = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
    const options = {
      hostname,
      port,
      path: methodPath,
      method: 'POST',
      headers,
      timeout: timeoutMs,
      ...(protocol === 'https' && isLoopback ? { rejectUnauthorized: false } : {}),
    };

    const req = client.request(options, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
          try {
            resolve(JSON.parse(text || '{}'));
          } catch (err) {
            reject(new Error(`Invalid JSON response: ${err.message}`));
          }
        } else {
          reject(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 240)}`));
        }
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error(`RPC timeout after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function fetchFromLanguageServer() {
  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddress) {
    return null;
  }

  const rpcPath = '/exa.language_server_pb.LanguageServerService/GetUserStatus';
  const primaryProto = state.preferredProtocol || 'http';
  let data = null;
  let protocolUsed = primaryProto;

  try {
    data = await postConnectRpc(primaryProto, lsAddress, rpcPath, csrfToken, {});
    state.preferredProtocol = primaryProto;
  } catch (primaryErr) {
    const isTimeout = /timeout/i.test(primaryErr.message);
    const canTryAltProto = !state.preferredProtocol && !isTimeout;
    if (!canTryAltProto) {
      throw new Error(`同步超时或暂不可达 (${primaryErr.message})`);
    }
    const altProto = primaryProto === 'http' ? 'https' : 'http';
    try {
      protocolUsed = altProto;
      data = await postConnectRpc(altProto, lsAddress, rpcPath, csrfToken, {});
      state.preferredProtocol = altProto;
    } catch {
      throw new Error(`Language Server 暂不可达 (${primaryErr.message})`);
    }
  }

  // If GetUserStatus didn't include model configs, optionally try GetCommandModelConfigs
  const hasModels = Boolean(
    data?.userStatus?.cascadeModelConfigData?.clientModelConfigs?.length ||
      data?.userStatus?.quotaGroups?.length ||
      data?.clientModelConfigs?.length
  );
  if (!hasModels) {
    try {
      const extra = await postConnectRpc(
        protocolUsed,
        lsAddress,
        '/exa.language_server_pb.LanguageServerService/GetCommandModelConfigs',
        csrfToken,
        {}
      );
      if (extra?.clientModelConfigs?.length) {
        data.clientModelConfigs = extra.clientModelConfigs;
      }
    } catch {
      // optional enrichment
    }
  }

  return { payload: data, source: `antigravity-ls (${protocolUsed})` };
}

function parseAgyUsageText(text) {
  const pools = [];
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    const pctMatch = line.match(/(\d+(?:\.\d+)?)\s*%/);
    if (!pctMatch) continue;
    const pct = clampPct(Number(pctMatch[1]));
    const name = line
      .replace(/\[.*?\]/g, '')
      .replace(/[█▓▒░━─=]+/g, '')
      .replace(/\d+(?:\.\d+)?\s*%.*$/, '')
      .trim();
    if (!name) continue;
    const isoMatch = line.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/);
    pools.push({
      id: `cli:${name.toLowerCase().replace(/\s+/g, '-')}`,
      name,
      remainingPct: pct,
      resetTime: isoMatch ? isoMatch[0] : null,
      windowType: inferWindowType(name, isoMatch ? isoMatch[0] : null, Date.now()),
      models: [name],
    });
  }
  return { userStatus: { quotaGroups: pools } };
}

function fetchFromAgyCli() {
  return new Promise((resolve) => {
    const candidates = ['agy'];
    if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
      candidates.push(path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'));
    }

    const tryNext = (idx) => {
      if (idx >= candidates.length) {
        resolve(null);
        return;
      }
      const bin = candidates[idx];
      execFile(bin, ['usage', '--json'], { timeout: 7000, windowsHide: true }, (err, stdout) => {
        if (err || !stdout) {
          tryNext(idx + 1);
          return;
        }
        try {
          const parsed = JSON.parse(stdout);
          if (parsed?.userStatus || parsed?.quotaGroups) {
            resolve({ payload: parsed, source: 'agy-cli' });
            return;
          }
          if (typeof parsed?.response === 'string' && parsed.response.trim()) {
            resolve({ payload: parseAgyUsageText(parsed.response), source: 'agy-cli' });
            return;
          }
        } catch {
          const fallback = parseAgyUsageText(stdout);
          if (fallback.userStatus.quotaGroups.length > 0) {
            resolve({ payload: fallback, source: 'agy-cli' });
            return;
          }
        }
        tryNext(idx + 1);
      });
    };

    tryNext(0);
  });
}

// ---------------------------------------------------------------------------
// Polling & SSE Broadcast
// ---------------------------------------------------------------------------

function sanitizeRawPreview(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const clone = JSON.parse(JSON.stringify(payload));
  if (clone.userStatus?.email) {
    const [u, d] = String(clone.userStatus.email).split('@');
    if (u && d) clone.userStatus.email = `${u.slice(0, 2)}***@${d}`;
  }
  return clone;
}

function buildClientPayload() {
  return {
    connected: state.connected,
    source: state.source,
    error: state.error,
    lastWarning: state.lastWarning,
    consecutiveFailures: state.consecutiveFailures,
    lastPollAt: state.lastPollAt,
    lastSuccessAt: state.lastSuccessAt,
    pollIntervalMs: state.pollIntervalMs,
    uptimeSec: Math.floor((Date.now() - state.startedAt) / 1000),
    env: {
      hasLsAddress: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS),
      hasCsrfToken: Boolean(process.env.ANTIGRAVITY_CSRF_TOKEN),
      sidecarPort: PORT,
    },
    widget: getWidgetStatus(),
    snapshot: state.snapshot,
    history: state.history,
    rawPreview: state.rawPreview,
  };
}

function broadcastSse(eventName, dataObj) {
  if (sseClients.size === 0) return;
  const frame = `event: ${eventName}\ndata: ${JSON.stringify(dataObj)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(frame);
    } catch {
      sseClients.delete(res);
    }
  }
}

async function pollOnce(trigger = 'interval') {
  if (state.inFlight) return buildClientPayload();
  state.inFlight = true;
  state.lastPollAt = new Date().toISOString();

  try {
    let fetched = await fetchFromLanguageServer();
    if (!fetched) {
      fetched = await fetchFromAgyCli();
    }

    if (!fetched) {
      state.connected = false;
      state.source = 'waiting';
      state.error =
        '未检测到 Antigravity 运行时环境变量 (ANTIGRAVITY_LS_ADDRESS) 或 agy CLI。请在 Antigravity 中启用 Quota Monitor 插件后由宿主自动拉起。';
      broadcastSse('snapshot', buildClientPayload());
      return buildClientPayload();
    }

    const normalized = normalizeUserStatus(fetched.payload, fetched.source);
    const newEvents = recordAnalytics(normalized);

    state.snapshot = normalized;
    state.rawPreview = sanitizeRawPreview(fetched.payload);
    state.source = fetched.source;
    state.connected = true;
    state.consecutiveFailures = 0;
    state.lastWarning = null;
    state.error = null;
    state.lastSuccessAt = normalized.timestamp;

    const payload = buildClientPayload();
    broadcastSse('snapshot', payload);
    if (newEvents.length > 0) {
      broadcastSse('delta', { trigger, events: newEvents, timestamp: normalized.timestamp });
    }
    return payload;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    state.consecutiveFailures += 1;
    state.lastWarning = msg;
    // Tolerate up to 2 transient timeouts when we already have fresh cached data
    if (!state.snapshot || state.consecutiveFailures >= 3) {
      state.connected = false;
      state.error = `刷新失败（已连续 ${state.consecutiveFailures} 次）：${msg}`;
    }
    broadcastSse('snapshot', buildClientPayload());
    return buildClientPayload();
  } finally {
    state.inFlight = false;
  }
}

function schedulePolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    pollOnce('interval').catch(() => {});
  }, state.pollIntervalMs);
  pollTimer.unref?.();
}

// ---------------------------------------------------------------------------
// HTTP Server
// ---------------------------------------------------------------------------

const STATIC_FILES = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/styles.css': { file: 'styles.css', type: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'application/javascript; charset=utf-8' },
};

function sendJson(res, statusCode, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size <= 32 * 1024) chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  const pathname = parsedUrl.pathname;
  const isRoute = (suffix) => pathname === suffix || pathname.endsWith(suffix);

  if (req.method === 'GET' && (isRoute('/health') || isRoute('/healthz'))) {
    return sendJson(res, 200, {
      ok: true,
      service: 'quota-monitor',
      connected: state.connected,
      source: state.source,
      uptimeSec: Math.floor((Date.now() - state.startedAt) / 1000),
      pollIntervalMs: state.pollIntervalMs,
    });
  }

  if (req.method === 'GET' && isRoute('/api/status')) {
    return sendJson(res, 200, {
      status: 'ok',
      port: PORT,
      connected: state.connected,
      source: state.source,
      error: state.error,
      pollIntervalMs: state.pollIntervalMs,
      sseClients: sseClients.size,
      lastPollAt: state.lastPollAt,
      lastSuccessAt: state.lastSuccessAt,
      dataDir: DATA_DIR,
      env: {
        hasLsAddress: Boolean(process.env.ANTIGRAVITY_LS_ADDRESS),
        hasCsrfToken: Boolean(process.env.ANTIGRAVITY_CSRF_TOKEN),
      },
    });
  }

  if (req.method === 'GET' && isRoute('/api/quota')) {
    if (!state.snapshot && !state.inFlight) {
      await pollOnce('api');
    }
    return sendJson(res, 200, buildClientPayload());
  }

  if (req.method === 'GET' && isRoute('/api/history')) {
    return sendJson(res, 200, state.history);
  }

  if (req.method === 'POST' && isRoute('/api/refresh')) {
    const data = await pollOnce('manual');
    return sendJson(res, 200, data);
  }

  if (req.method === 'GET' && isRoute('/api/widget')) {
    return sendJson(res, 200, getWidgetStatus());
  }

  if (req.method === 'POST' && isRoute('/api/widget')) {
    const body = await readJsonBody(req);
    if (typeof body.autoStart === 'boolean') {
      state.widgetAutoStart = body.autoStart;
      saveWidgetSettings();
    }
    if (body.action === 'open') {
      spawnWidget();
    } else if (body.action === 'close') {
      stopWidget();
    } else if (body.action === 'toggle') {
      if (isWidgetRunning()) stopWidget();
      else spawnWidget();
    } else {
      broadcastSse('snapshot', buildClientPayload());
    }
    return sendJson(res, 200, buildClientPayload());
  }

  if (req.method === 'POST' && isRoute('/api/config')) {
    const body = await readJsonBody(req);
    if (body.action === 'clearHistory') {
      state.history = { series: [], events: [] };
      state.poolBaseline.clear();
      state.poolLastDistinct.clear();
      saveHistory();
      const payload = buildClientPayload();
      broadcastSse('snapshot', payload);
      return sendJson(res, 200, payload);
    }
    const requestedMs = Number(body.pollIntervalMs);
    if (ALLOWED_POLL_MS.has(requestedMs)) {
      state.pollIntervalMs = requestedMs;
      schedulePolling();
      const payload = buildClientPayload();
      broadcastSse('snapshot', payload);
      return sendJson(res, 200, payload);
    }
    return sendJson(res, 400, { error: 'Invalid config parameters' });
  }

  if (req.method === 'GET' && isRoute('/api/events')) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`retry: 3000\n`);
    res.write(`event: snapshot\ndata: ${JSON.stringify(buildClientPayload())}\n\n`);
    sseClients.add(res);

    const keepAlive = setInterval(() => {
      try {
        res.write(`: ping ${Date.now()}\n\n`);
      } catch {
        clearInterval(keepAlive);
        sseClients.delete(res);
      }
    }, 25000);

    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
    return;
  }

  if (req.method === 'GET' && (pathname === '/' || pathname === '' || pathname.endsWith('/index.html') || pathname.endsWith('/'))) {
    try {
      let html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
      const css = fs.readFileSync(path.join(PUBLIC_DIR, 'styles.css'), 'utf8');
      const js = fs.readFileSync(path.join(PUBLIC_DIR, 'app.js'), 'utf8');
      html = html.replace(
        '<link rel="stylesheet" href="./styles.css" />',
        `<style>\n${css}\n</style>`
      );
      html = html.replace(
        '<script type="module" src="./app.js"></script>',
        `<script type="module">\n${js}\n</script>`
      );
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      res.end(html);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Asset not found');
    }
    return;
  }

  if (req.method === 'GET' && STATIC_FILES[pathname]) {
    const entry = STATIC_FILES[pathname];
    const filePath = path.join(PUBLIC_DIR, entry.file);
    try {
      const content = fs.readFileSync(filePath);
      res.writeHead(200, {
        'Content-Type': entry.type,
        'Cache-Control': 'no-cache',
      });
      res.end(content);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Asset not found');
    }
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: 'Not found' }));
});

loadHistory();
loadWidgetSettings();

server.listen(PORT, HOST, () => {
  const agyKeys = Object.keys(process.env)
    .filter((k) => /^(ANTIGRAVITY|SIDECAR|PORT|PLUGIN)/i.test(k))
    .sort();
  console.log(`Quota Monitor listening on http://${HOST}:${PORT}`);
  console.log(`Env keys: ${agyKeys.join(', ')}`);
  pollOnce('startup').catch(() => {});
  schedulePolling();
  if (state.widgetAutoStart && process.env.QUOTA_MONITOR_NO_WIDGET !== '1') {
    setTimeout(() => spawnWidget(), 500).unref?.();
  }
});

function shutdown() {
  stopWidget();
  if (pollTimer) clearInterval(pollTimer);
  for (const res of sseClients) {
    try {
      res.end();
    } catch {
      // ignore
    }
  }
  sseClients.clear();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
