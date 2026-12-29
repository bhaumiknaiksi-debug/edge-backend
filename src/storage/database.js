'use strict';
const { Pool } = require('pg');

const TRANSIENT_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'ECONNREFUSED', '57P01', '57P02', '57P03', '08006', '08001', '08004', 'XX000']);

function clampInt(raw, min, max, fallback) {
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

function safeErrorCode(err) {
  const code = String(err && (err.code || err.name) || '');
  return /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : 'UNKNOWN';
}

function isTransientDbError(err) {
  if (!err) return false;
  if (TRANSIENT_CODES.has(String(err.code || ''))) return true;
  return /timeout|connection terminated|terminating connection|econnreset|etimedout/i.test(String(err.message || ''));
}

async function withDbRetry(fn, { attempts = 3, baseDelayMs = 500 } = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try { return await fn(); }
    catch (err) {
      lastErr = err;
      if (i + 1 >= attempts || !isTransientDbError(err)) throw err;
      await new Promise(r => setTimeout(r, baseDelayMs * (i + 1)));
    }
  }
  throw lastErr;
}

async function pingDatabase(pool) {
  if (!pool || typeof pool.query !== 'function') return { configured: false, ok: false };
  const started = Date.now();
  try {
    await withDbRetry(() => pool.query('SELECT 1'), { attempts: 2, baseDelayMs: 250 });
    return { configured: true, ok: true, latencyMs: Date.now() - started };
  } catch (err) {
    return { configured: true, ok: false, latencyMs: Date.now() - started, errorCode: safeErrorCode(err) };
  }
}

async function ensureRuntimeIndexes(pool) {
  if (!pool || typeof pool.query !== 'function') return false;
  try {
    await pool.query('CREATE INDEX IF NOT EXISTS edge_evidence_v1_type_recorded_idx ON edge_evidence_v1(record_type, recorded_at DESC, record_key DESC)');
    return true;
  } catch (_) {
    return false;
  }
}

function createDatabase(env = process.env) {
  const connectionString = env.EDGE_DATA_DATABASE_URL || env.EDGE_PUSH_DATABASE_URL;
  if (!connectionString) return null;
  const max = clampInt(env.EDGE_PG_POOL_MAX, 2, 15, 5);
  const pool = new Pool({
    connectionString,
    max,
    connectionTimeoutMillis: 8000,
    idleTimeoutMillis: 30000,
    statement_timeout: 15000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10000
  });
  pool.on('error', err => console.error('[data store] idle database connection failed', safeErrorCode(err)));
  return pool;
}

async function queryDatabaseSize(pool) {
  if (!pool || typeof pool.query !== 'function') return null;
  try {
    const res = await pool.query('SELECT pg_database_size(current_database())::bigint AS bytes');
    const bytes = Number(res?.rows?.[0]?.bytes);
    return Number.isFinite(bytes) && bytes >= 0 ? bytes : null;
  } catch (_) {
    return null;
  }
}

module.exports = { createDatabase, isTransientDbError, withDbRetry, pingDatabase, ensureRuntimeIndexes, queryDatabaseSize };
