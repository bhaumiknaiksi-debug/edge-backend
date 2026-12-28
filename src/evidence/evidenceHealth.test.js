'use strict';
const assert=require('assert');const {isTradingDay,daySummary,buildEvidenceHealth}=require('./evidenceHealth');
const rows=[{id:'a',recordType:'POLL_SNAPSHOT',timestamp:'2026-09-30T04:00:00.000Z',strategy:'WAIT',orchestrationStatus:'NO_TRADE'},{id:'b',recordType:'POLL_SNAPSHOT',timestamp:'2026-09-30T04:01:00.000Z',strategy:'WAIT',orchestrationStatus:'NO_TRADE'}];
assert.equal(isTradingDay('2026-10-02'),false);assert.equal(isTradingDay('2026-09-30'),true);assert.equal(daySummary(rows,'2026-09-30').noTradeDay,true);
let h=buildEvidenceHealth({rows,storage:{durable:true},archive:{configured:true,lastBackup:'2026-09-30T04:02:00.000Z',recordsBackedUp:2,lastVerification:{ok:true,timestamp:'2026-09-30T04:02:30.000Z'}},harvester:{},now:new Date('2026-09-30T11:00:00.000Z')});assert.equal(h.healthy,true);assert.equal(h.archive.syncedThroughLastAppend,true);assert.equal(h.noTradeDays,1);assert.equal(h.verifiedMarketDays,1);assert.deepEqual(h.missingSessions,[]);
h=buildEvidenceHealth({rows,storage:{durable:true},archive:{configured:true,lastBackup:'2026-09-30T03:59:00.000Z',recordsBackedUp:1},harvester:{},now:new Date('2026-09-30T04:10:00.000Z'),staleAfterMinutes:5});assert(h.issues.includes('APPEND_STALE_DURING_MARKET'));assert(h.issues.includes('ARCHIVE_NOT_CAUGHT_UP'));
const gapRows=rows.concat([{id:'c',recordType:'POLL_SNAPSHOT',timestamp:'2026-10-05T04:00:00.000Z',strategy:'WAIT',orchestrationStatus:'NO_TRADE'}]);
const gap=buildEvidenceHealth({rows:gapRows,storage:{durable:true},archive:{configured:false},harvester:{},now:new Date('2026-10-05T11:00:00.000Z')});
assert(gap.missingSessions.includes('2026-10-01'),'trading-day gap must be detected');assert(!gap.missingSessions.includes('2026-10-02'),'NSE holiday must not be reported missing');
// Event-driven evidence is sparse by design; check successful market polling, not writes.
const sparse=buildEvidenceHealth({rows,storage:{durable:true},archive:{configured:false},harvester:{},
  now:new Date('2026-09-30T04:30:00Z'),collectionMode:'LIGHTWEIGHT',lastPollAt:'2026-09-30T04:29:00Z'});
assert.equal(sparse.collectionMode,'LIGHTWEIGHT');
assert.equal(sparse.appendFresh,true);
assert.equal(sparse.storedEvidenceFresh,false);
assert(!sparse.issues.includes('APPEND_STALE_DURING_MARKET'));
const stalled=buildEvidenceHealth({rows,storage:{durable:true},archive:{configured:false},harvester:{},
  now:new Date('2026-09-30T04:30:00Z'),collectionMode:'LIGHTWEIGHT',lastPollAt:'2026-09-30T04:18:00Z'});
assert(stalled.issues.includes('POLL_STALE_DURING_MARKET'));
// A cold-start response must not claim health before durable restoration, even after close.
const starting=buildEvidenceHealth({rows:[],storage:{provider:'POSTGRES',durable:true},initialized:false,
  now:new Date('2026-10-26T11:00:00Z')});
assert.equal(starting.healthy,false);
assert(starting.issues.includes('EVIDENCE_INITIALIZING'));
assert.equal(starting.collector.initialized,false);
const verificationFailed=buildEvidenceHealth({rows,storage:{provider:'POSTGRES',durable:true,lastVerification:{ok:false}},
  now:new Date('2026-09-30T11:00:00Z')});
assert(verificationFailed.issues.includes('STORAGE_VERIFICATION_FAILED'));
const researchFailed=buildEvidenceHealth({rows,storage:{durable:true},researchHarvester:{lastError:'TEST_FAILURE'},
  now:new Date('2026-09-30T11:00:00Z')});
assert(researchFailed.issues.includes('RESEARCH_HARVESTER_ERROR'));
assert.equal(sparse.counterScope,'LOADED_WORKING_SET');
assert.equal(sparse.continuousCollectionVerified,false);
// Off-hours cold-start CLOSED polls must not register today as an active no-trade session before open.
const offHours=[
  {id:'prev',recordType:'POLL_SNAPSHOT',marketPhase:'OPEN',timestamp:'2026-12-28T04:00:00.000Z',strategy:'WAIT',orchestrationStatus:'NO_TRADE'},
  {id:'cold',recordType:'POLL_SNAPSHOT',marketPhase:'CLOSED',timestamp:'2026-12-28T22:47:30.000Z',strategy:'LONG_CALL',orchestrationStatus:'MARKET_CLOSED'}
];
const preOpenHealth=buildEvidenceHealth({rows:offHours,storage:{durable:true},now:new Date('2026-12-28T22:50:00.000Z')});
assert.equal(preOpenHealth.today.date,'2026-12-29');
assert.equal(preOpenHealth.today.polls,0);
assert.equal(preOpenHealth.today.noTradeDay,false);
assert.equal(preOpenHealth.healthy,true);
// Memory working-set eviction must not trigger MISSING_SESSIONS if Postgres persistedSessionDates covers intermediate sessions.
const evicted=[
  {id:'dec23',recordType:'POLL_SNAPSHOT',marketPhase:'OPEN',timestamp:'2026-12-23T04:00:00.000Z',strategy:'WAIT',orchestrationStatus:'NO_TRADE'}
];
const recoveredHealth=buildEvidenceHealth({rows:evicted,storage:{durable:true},persistedSessionDates:['2026-12-23','2026-12-24','2026-12-28'],now:new Date('2026-12-28T22:50:00.000Z')});
assert.deepEqual(recoveredHealth.missingSessions,[]);
assert.equal(recoveredHealth.healthy,true);
// 2027 holiday awareness
assert.equal(isTradingDay('2027-01-26'),false);
assert.equal(isTradingDay('2027-01-01'),true);
console.log('evidenceHealth tests passed');
