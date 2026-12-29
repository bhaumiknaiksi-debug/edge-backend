'use strict';
const assert = require('node:assert/strict');
const { createFreeTierQuotaMonitor, isQuotaExceededError } = require('./freeTierQuota');

{
  let t = Date.parse('2026-12-28T03:45:00Z');
  const warnings = [];
  const q = createFreeTierQuotaMonitor({
    now: () => t,
    onWarning: w => warnings.push(w)
  });

  // Auto-suspend detection: two queries 2m apart stay in one active session, then a 10m silence lets Neon suspend.
  q.recordDbQuery({ readBytes: 1024 });
  t += 2 * 60000;
  q.recordDbQuery({ readBytes: 2048 });
  assert.equal(q.status().neon.likelySuspended, false);

  t += 10 * 60000; // > 5m auto-suspend window
  assert.equal(q.status().neon.likelySuspended, true);
  // Active DB window = 2m gap + 5m suspend timeout = 7m = 0.117 hrs (~0.029 CU-hrs)
  const st = q.status();
  assert.ok(st.neon.estimatedActiveHours >= 0.11 && st.neon.estimatedActiveHours <= 0.12);
  assert.equal(st.mode, 'NORMAL');
  assert.equal(st.conserving, false);

  // Storage warning at >= 75% (e.g. 800 MB of 1024 MB)
  q.recordDbSize(800 * 1024 * 1024);
  assert.equal(q.status().mode, 'WARNING');
  assert.equal(q.shouldConserve(), false);
  assert.equal(warnings.some(w => w.key === 'neon_storage' && w.level === 'WARNING_75'), true);

  // Egress reaches >= 90% -> triggers CRITICAL warning and graceful CONSERVE mode
  q.recordDbQuery({ readBytes: 4700 * 1024 * 1024 });
  assert.equal(q.status().mode, 'CONSERVE');
  assert.equal(q.shouldConserve(), true);
  assert.equal(warnings.some(w => w.key === 'neon_egress' && w.level === 'CRITICAL_90'), true);

  // Month rollover resets monthly counters and exits CONSERVE automatically
  t = Date.parse('2027-01-01T00:05:00Z');
  assert.equal(q.status().month, '2027-01');
  assert.equal(q.status().neon.trackedEgressMb, 0);
  assert.equal(q.shouldConserve(), false);

  // HTTP 402 / quota error forces immediate CONSERVE
  assert.equal(isQuotaExceededError(new Error('HTTP 402 quota exceeded')), true);
  assert.equal(isQuotaExceededError({ code: '53300', message: 'too many connections' }), true);
  assert.equal(isQuotaExceededError(new Error('ECONNRESET')), false);

  assert.equal(q.recordDbError({ code: 'XX000', message: 'Your project has exceeded the data transfer quota' }), true);
  assert.equal(q.shouldConserve(), true);
  assert.equal(q.status().quotaBreached, true);
}

console.log('freeTierQuota PASS: auto-suspend accounting, 75%/90% alerts, month rollover, 402/quota graceful CONSERVE');
