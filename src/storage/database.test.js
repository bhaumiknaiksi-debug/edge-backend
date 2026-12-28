'use strict';
const assert = require('node:assert/strict');
const { createDatabase, isTransientDbError, withDbRetry, pingDatabase, ensureRuntimeIndexes } = require('./database');

(async () => {
  assert.equal(createDatabase({}), null);

  assert.equal(isTransientDbError({ code: 'ECONNRESET' }), true);
  assert.equal(isTransientDbError({ code: '57P01' }), true);
  assert.equal(isTransientDbError({ message: 'Connection terminated unexpectedly' }), true);
  assert.equal(isTransientDbError({ code: '42P01', message: 'relation does not exist' }), false);

  let attempts = 0;
  const val = await withDbRetry(async () => {
    attempts++;
    if (attempts < 3) {
      const e = new Error('transient');
      e.code = 'ETIMEDOUT';
      throw e;
    }
    return 'ok';
  }, { attempts: 3, baseDelayMs: 5 });
  assert.equal(val, 'ok');
  assert.equal(attempts, 3);

  let permAttempts = 0;
  await assert.rejects(() => withDbRetry(async () => {
    permAttempts++;
    const e = new Error('bad sql');
    e.code = '42601';
    throw e;
  }, { attempts: 3, baseDelayMs: 5 }));
  assert.equal(permAttempts, 1);

  assert.deepEqual(await pingDatabase(null), { configured: false, ok: false });

  let pingTries = 0;
  const pingRes = await pingDatabase({
    async query(sql) {
      assert.equal(sql, 'SELECT 1');
      pingTries++;
      if (pingTries === 1) {
        const e = new Error('reset');
        e.code = 'ECONNRESET';
        throw e;
      }
      return { rows: [{ '?column?': 1 }] };
    }
  });
  assert.equal(pingRes.configured, true);
  assert.equal(pingRes.ok, true);
  assert.equal(pingTries, 2);

  let idxRan = false;
  assert.equal(await ensureRuntimeIndexes({ async query(sql) { idxRan = /edge_evidence_v1_type_recorded_idx/.test(sql); } }), true);
  assert.equal(idxRan, true);
  assert.equal(await ensureRuntimeIndexes({ async query() { throw new Error('readonly'); } }), false);

  console.log('Database resilience tests PASS: pool null safety, transient retry, pingDatabase, runtime index guard');
})().catch(err => { console.error(err); process.exit(1); });
