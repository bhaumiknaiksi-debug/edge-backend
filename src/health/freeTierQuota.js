'use strict';

// Tracks runtime usage against documented free-tier allowances (Dec 2026):
// - Neon Free: 100 CU-hours/mo (at 0.25 CU, ~400 active hrs; auto-suspends after 5m idle),
//   1 GB storage/project, 5 GB public network transfer/month (HTTP 402 when exceeded).
// - Render Free Web Service: 750 instance hours/mo, 100 GB egress/mo (15m idle spin-down).
// - Upstox Standard API: Free tier, 50 req/sec.

const DEFAULTS = Object.freeze({
  neonCuSize: 0.25,
  neonCuHoursLimit: 100,
  neonAutoSuspendMs: 5 * 60000,
  neonStorageMbLimit: 1024,
  neonEgressMbLimit: 5120,
  renderHoursLimit: 750,
  upstoxReqPerSecLimit: 50
});

const QUOTA_ERROR_RE = /(402|data transfer quota|quota exceeded|limit reached|too many connections|53300|53400|suspended)/i;

function utcMonth(ms) {
  return new Date(ms).toISOString().slice(0, 7);
}

function round(v, dp = 2) {
  return Number.isFinite(v) ? Number(v.toFixed(dp)) : 0;
}

function isQuotaExceededError(err) {
  if (!err) return false;
  const text = `${err.code || ''} ${err.status || ''} ${err.statusCode || ''} ${err.message || ''}`;
  return QUOTA_ERROR_RE.test(text);
}

function createFreeTierQuotaMonitor({
  now = Date.now,
  limits = {},
  onWarning = null,
  env = process.env
} = {}) {
  const cfg = {
    neonCuSize: Number(env.EDGE_NEON_CU_SIZE) || limits.neonCuSize || DEFAULTS.neonCuSize,
    neonCuHoursLimit: Number(env.EDGE_NEON_CU_HOURS_LIMIT) || limits.neonCuHoursLimit || DEFAULTS.neonCuHoursLimit,
    neonAutoSuspendMs: limits.neonAutoSuspendMs || DEFAULTS.neonAutoSuspendMs,
    neonStorageMbLimit: Number(env.EDGE_NEON_STORAGE_MB_LIMIT) || limits.neonStorageMbLimit || DEFAULTS.neonStorageMbLimit,
    neonEgressMbLimit: Number(env.EDGE_NEON_EGRESS_MB_LIMIT) || limits.neonEgressMbLimit || DEFAULTS.neonEgressMbLimit,
    renderHoursLimit: Number(env.EDGE_RENDER_HOURS_LIMIT) || limits.renderHoursLimit || DEFAULTS.renderHoursLimit,
    upstoxReqPerSecLimit: limits.upstoxReqPerSecLimit || DEFAULTS.upstoxReqPerSecLimit
  };

  let activeMonth = utcMonth(now());
  let dbActiveMs = 0;
  let dbWindowStart = null;
  let dbLastQueryAt = null;
  let dbQueries = 0;
  let dbReadBytes = 0;
  let dbWriteBytes = 0;
  let dbSizeBytes = null;
  let dbSizeCheckedAt = null;
  let dbQuotaBreached = false;
  let dbQuotaBreachReason = null;

  const startedAt = now();
  let processAwakeMs = 0;
  let lastAwakeMark = startedAt;
  const upstoxCalls = [];
  const warnedKeys = new Set();

  function rolloverIfNeeded(ts) {
    const m = utcMonth(ts);
    if (m === activeMonth) return;
    activeMonth = m;
    dbActiveMs = 0;
    dbWindowStart = null;
    dbLastQueryAt = null;
    dbQueries = 0;
    dbReadBytes = 0;
    dbWriteBytes = 0;
    dbQuotaBreached = false;
    dbQuotaBreachReason = null;
    processAwakeMs = 0;
    lastAwakeMark = ts;
    warnedKeys.clear();
  }

  function advanceProcessClock(ts) {
    if (ts > lastAwakeMark) {
      // Bound single jump to <= 5m so sleep gaps on sleeping hosts aren't miscounted as awake time.
      processAwakeMs += Math.min(5 * 60000, ts - lastAwakeMark);
      lastAwakeMark = ts;
    }
  }

  function emitWarn(key, level, detail) {
    const fullKey = `${activeMonth}|${key}|${level}`;
    if (warnedKeys.has(fullKey)) return;
    warnedKeys.add(fullKey);
    if (typeof onWarning === 'function') {
      try { onWarning({ key, level, month: activeMonth, detail }); } catch (_) {}
    }
  }

  function evaluateWarnings(snap) {
    const checks = [
      ['neon_cu_hours', snap.neon.cuHoursPct],
      ['neon_egress', snap.neon.egressPct],
      ['neon_storage', snap.neon.storagePct],
      ['render_hours', snap.compute.processHoursPct]
    ];
    for (const [metric, pct] of checks) {
      if (pct === null) continue;
      if (pct >= 90) emitWarn(metric, 'CRITICAL_90', `${metric} reached ${pct}% of free tier`);
      else if (pct >= 75) emitWarn(metric, 'WARNING_75', `${metric} reached ${pct}% of free tier`);
    }
    if (dbQuotaBreached) emitWarn('neon_quota_breached', 'EXCEEDED', dbQuotaBreachReason || 'QUOTA_EXCEEDED');
  }

  function recordDbQuery({ readBytes = 0, writeBytes = 0, at = now() } = {}) {
    rolloverIfNeeded(at);
    advanceProcessClock(at);
    dbQueries++;
    if (Number.isFinite(readBytes) && readBytes > 0) dbReadBytes += readBytes;
    if (Number.isFinite(writeBytes) && writeBytes > 0) dbWriteBytes += writeBytes;

    if (dbWindowStart === null || dbLastQueryAt === null || at - dbLastQueryAt > cfg.neonAutoSuspendMs) {
      // Close out previous active session (running until lastQuery + autoSuspend idle window).
      if (dbWindowStart !== null && dbLastQueryAt !== null) {
        dbActiveMs += (dbLastQueryAt - dbWindowStart) + cfg.neonAutoSuspendMs;
      }
      dbWindowStart = at;
    }
    dbLastQueryAt = at;
    evaluateWarnings(status(at));
  }

  function recordDbError(err, at = now()) {
    rolloverIfNeeded(at);
    if (isQuotaExceededError(err)) {
      dbQuotaBreached = true;
      dbQuotaBreachReason = String(err?.code || 'QUOTA_EXCEEDED').slice(0, 40);
      evaluateWarnings(status(at));
      return true;
    }
    return false;
  }

  function recordDbSize(bytes, at = now()) {
    rolloverIfNeeded(at);
    if (Number.isFinite(bytes) && bytes >= 0) {
      dbSizeBytes = bytes;
      dbSizeCheckedAt = at;
      evaluateWarnings(status(at));
    }
  }

  function recordUpstoxCall(at = now()) {
    advanceProcessClock(at);
    upstoxCalls.push(at);
    while (upstoxCalls.length && at - upstoxCalls[0] > 60000) upstoxCalls.shift();
  }

  function recordHeartbeat(at = now()) {
    rolloverIfNeeded(at);
    advanceProcessClock(at);
    evaluateWarnings(status(at));
  }

  function computeActiveDbMs(at) {
    let total = dbActiveMs;
    if (dbWindowStart !== null && dbLastQueryAt !== null) {
      const idleGap = Math.max(0, at - dbLastQueryAt);
      const tail = Math.min(idleGap, cfg.neonAutoSuspendMs);
      total += (dbLastQueryAt - dbWindowStart) + tail;
    }
    return total;
  }

  function status(at = now()) {
    rolloverIfNeeded(at);
    const activeMs = computeActiveDbMs(at);
    const activeHours = activeMs / 3600000;
    const cuHours = activeHours * cfg.neonCuSize;
    const cuHoursPct = round((cuHours / cfg.neonCuHoursLimit) * 100);
    const egressMb = dbReadBytes / (1024 * 1024);
    const egressPct = round((egressMb / cfg.neonEgressMbLimit) * 100);
    const storageMb = dbSizeBytes !== null ? dbSizeBytes / (1024 * 1024) : null;
    const storagePct = storageMb !== null ? round((storageMb / cfg.neonStorageMbLimit) * 100) : null;
    const processHours = processAwakeMs / 3600000;
    const processHoursPct = round((processHours / cfg.renderHoursLimit) * 100);
    const upstoxPerMin = upstoxCalls.filter(t => at - t <= 60000).length;
    const upstoxPeakPerSec = round(upstoxPerMin / 60, 3);
    const idleForMs = dbLastQueryAt !== null ? Math.max(0, at - dbLastQueryAt) : null;
    const neonLikelySuspended = dbLastQueryAt === null || idleForMs >= cfg.neonAutoSuspendMs;

    const maxPct = Math.max(cuHoursPct, egressPct, storagePct ?? 0);
    const mode = dbQuotaBreached || maxPct >= 90 ? 'CONSERVE' : maxPct >= 75 ? 'WARNING' : 'NORMAL';

    return {
      month: activeMonth,
      mode,
      conserving: mode === 'CONSERVE',
      quotaBreached: dbQuotaBreached,
      breachReason: dbQuotaBreachReason,
      warnings: Array.from(warnedKeys),
      neon: {
        cuSize: cfg.neonCuSize,
        estimatedActiveHours: round(activeHours, 3),
        estimatedCuHours: round(cuHours, 3),
        cuHoursLimit: cfg.neonCuHoursLimit,
        cuHoursPct,
        likelySuspended: neonLikelySuspended,
        idleMinutes: idleForMs !== null ? round(idleForMs / 60000, 1) : null,
        queriesObserved: dbQueries,
        trackedEgressMb: round(egressMb, 3),
        egressLimitMb: cfg.neonEgressMbLimit,
        egressPct,
        databaseSizeMb: storageMb !== null ? round(storageMb, 2) : null,
        storageLimitMb: cfg.neonStorageMbLimit,
        storagePct,
        sizeCheckedAt: dbSizeCheckedAt ? new Date(dbSizeCheckedAt).toISOString() : null
      },
      compute: {
        estimatedAwakeHours: round(processHours, 3),
        renderFreeLimitHours: cfg.renderHoursLimit,
        processHoursPct
      },
      upstox: {
        callsLastMinute: upstoxPerMin,
        avgReqPerSec: upstoxPeakPerSec,
        freeLimitReqPerSec: cfg.upstoxReqPerSecLimit
      }
    };
  }

  return {
    recordDbQuery,
    recordDbError,
    recordDbSize,
    recordUpstoxCall,
    recordHeartbeat,
    shouldConserve: (at = now()) => status(at).conserving,
    status
  };
}

module.exports = { createFreeTierQuotaMonitor, isQuotaExceededError, DEFAULTS };
