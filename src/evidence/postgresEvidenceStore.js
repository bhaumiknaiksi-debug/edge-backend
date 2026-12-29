'use strict';
const crypto = require('crypto');
const zlib = require('zlib');
function createPostgresEvidenceStore({ pool, limit = 10000, quotaMonitor = null }) {
  let writeError = null, lastPersistedAt = null, restoredRecords = 0, lastVerification = null;
  function key(r) { return crypto.createHash('sha256').update(String(r.recordType || '') + '|' + (r.id || JSON.stringify(r))).digest('hex'); }
  async function load() {
    try {
      const snapshotBudget = Math.max(25, Math.min(limit, Math.floor(limit / 2)));
      const result = await pool.query(
        'SELECT payload_gzip FROM edge_evidence_v1 WHERE record_key IN (' +
        'SELECT record_key FROM (' +
        '(SELECT record_key FROM edge_evidence_v1 ORDER BY recorded_at DESC, record_key DESC LIMIT $1) ' +
        'UNION ' +
        '(SELECT record_key FROM edge_evidence_v1 WHERE record_type = \'POLL_SNAPSHOT\' ORDER BY recorded_at DESC, record_key DESC LIMIT $2)' +
        ') keys) ORDER BY recorded_at DESC, record_key DESC LIMIT $3',
        [limit, snapshotBudget, limit]
      );
      const readBytes = result.rows.reduce((a, r) => a + (r.payload_gzip?.length || 0), 0);
      quotaMonitor?.recordDbQuery?.({ readBytes });
      const rows = result.rows.map(r => JSON.parse(zlib.gunzipSync(r.payload_gzip).toString('utf8'))).reverse();
      restoredRecords = rows.length; writeError = null;
      return rows;
    } catch (e) { quotaMonitor?.recordDbError?.(e); writeError = 'DATABASE_RESTORE_FAILED'; throw e; }
  }
  async function sessionDates(lookbackDays = 30) {
    try {
      const days = Math.max(1, Math.min(365, Math.floor(Number(lookbackDays) || 30)));
      const res = await pool.query(
        "SELECT DISTINCT to_char((recorded_at AT TIME ZONE 'Asia/Kolkata')::date, 'YYYY-MM-DD') AS session_date " +
        "FROM edge_evidence_v1 WHERE record_type = 'POLL_SNAPSHOT' " +
        "AND (recorded_at AT TIME ZONE 'Asia/Kolkata')::time >= '09:15:00'::time " +
        "AND (recorded_at AT TIME ZONE 'Asia/Kolkata')::time < '15:45:00'::time " +
        "AND recorded_at >= NOW() - make_interval(days => $1) ORDER BY session_date ASC",
        [days]
      );
      quotaMonitor?.recordDbQuery?.({ readBytes: (res?.rows?.length || 0) * 16 });
      const dates = (res?.rows || []).map(r => r?.session_date).filter(d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d));
      return dates.length ? dates : null;
    } catch (e) { quotaMonitor?.recordDbError?.(e); return null; }
  }
  async function append(record) {
    try {
      const payload = zlib.gzipSync(Buffer.from(JSON.stringify(record)));
      await pool.query('INSERT INTO edge_evidence_v1(record_key,recorded_at,record_type,payload_gzip) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING', [key(record), record.timestamp, record.recordType || 'UNKNOWN', payload]);
      quotaMonitor?.recordDbQuery?.({ writeBytes: payload.length });
      lastPersistedAt = new Date().toISOString(); writeError = null; return true;
    } catch (e) { quotaMonitor?.recordDbError?.(e); writeError = 'DATABASE_APPEND_FAILED'; return false; }
  }
  // Read back one known persisted record, without INSERT/UPDATE/DELETE or an archive backup.
  // This is a bounded integrity check, not proof of full retention or continuous collection.
  async function verify(record) {
    const result = { provider:'POSTGRES', scope:'SINGLE_RECORD_READBACK', timestamp:new Date().toISOString(),
      ok:false, expectedRecords:record ? 1 : 0, verifiedRecords:0, verifiedRecordAt:record?.timestamp || null };
    try {
      if (!record) throw new Error('NO_PERSISTED_RECORDS_TO_VERIFY');
      const expected = JSON.stringify(record);
      const stored = await pool.query('SELECT payload_gzip FROM edge_evidence_v1 WHERE record_key = $1', [key(record)]);
      quotaMonitor?.recordDbQuery?.({ readBytes: stored.rows?.[0]?.payload_gzip?.length || 0 });
      if (stored.rows.length !== 1) throw new Error('PERSISTED_RECORD_NOT_FOUND');
      const decoded = JSON.parse(zlib.gunzipSync(stored.rows[0].payload_gzip).toString('utf8'));
      if (JSON.stringify(decoded) !== expected) throw new Error('PERSISTED_RECORD_MISMATCH');
      result.ok = true; result.verifiedRecords = 1;
    } catch (e) {
      quotaMonitor?.recordDbError?.(e);
      // Never expose database connection details or payload contents through the public probe.
      const expectedErrors = ['NO_PERSISTED_RECORDS_TO_VERIFY','PERSISTED_RECORD_NOT_FOUND','PERSISTED_RECORD_MISMATCH'];
      result.error = expectedErrors.includes(e.message) ? e.message : 'DATABASE_VERIFICATION_FAILED';
    }
    lastVerification = result;
    return { ...result };
  }
  return { load, append, verify, sessionDates, status: () => ({ provider:'POSTGRES', durable:true, writeError, lastPersistedAt, restoredRecords, lastVerification:lastVerification && {...lastVerification}, memoryLimit:limit, retention:'All persisted records retained; latest balanced records loaded for analysis' }) };
}
module.exports = { createPostgresEvidenceStore };
