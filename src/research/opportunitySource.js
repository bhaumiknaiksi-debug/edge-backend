'use strict';
const {gunzipSync}=require('node:zlib');
const TYPES=['POLL_SNAPSHOT','OPPORTUNITY_OBSERVATION','OUTCOME','RESEARCH_CANDIDATE_OUTCOME','OPPORTUNITY_OUTCOME','OPPORTUNITY_QUICK_EXIT','OPPORTUNITY_TRIGGER_EXIT_V2','OPPORTUNITY_TIMING_LAB','OPPORTUNITY_TIMING_LAB_OUTCOME'];
const pick=(x,keys)=>Object.fromEntries(keys.filter(k=>x?.[k]!==undefined).map(k=>[k,x[k]]));
function compactLegs(legs){
 const result=pick(legs,['lotSize','legDelta']);
 for(const name of ['buyLeg','sellLeg','ceShort','ceLong','peShort','peLong'])if(legs?.[name])result[name]=pick(legs[name],['contractId','instrumentKey','strike','type','bid','ask','premium','delta']);
 return result;
}
function compactPlan(p){return {...pick(p,['available','strategy','executionAllowed']),legs:compactLegs(p?.legs)};}
function projectRecord(r){
 const out=pick(r,['id','recordType','timestamp','observedAt','snapshotId','episodeId','tier','cardTier','attempt','terminal','nextRetryAt','expiry','strategy','orchestrationStatus','marketPhase']);
 if(r.recordType==='OPPORTUNITY_TIMING_LAB'){
  Object.assign(out,pick(r,['eventId','session','family','direction','confirmedAt','firstSeenAt','candleClosedAt','level','close','source','confirmation','strategyVersion','evidence','sourceRuleVersion','v3']));
  out.candidateQuotes=(r.candidateQuotes||[]).slice(0,3).map(q=>pick(q,['tier','strategy','expiry','contractId','instrumentKey','strike','type','lotSize','ask','bid','analysisAt','observedAt']));
 }
 if(r.recordType==='OPPORTUNITY_TIMING_LAB_OUTCOME')
  Object.assign(out,pick(r,['eventId','session','family','direction','entryTier','instrumentKey']));
 if(r.ruleSpec)out.ruleSpec=pick(r.ruleSpec,['version','implementationHash']);
 if(r.tradeLegs)out.tradeLegs=compactLegs(r.tradeLegs);
 if(r.signalTier)out.signalTier=typeof r.signalTier==='string'?r.signalTier:pick(r.signalTier,['tier','gates']);
 if(r.entry)out.entry=pick(r.entry,['triggerReady','priceReady','liquidityReady']);
 if(r.orchestration)out.orchestration=pick(r.orchestration,['status','gates','blockers']);
 if(r.researchCandidatePlans)out.researchCandidatePlans={plans:Object.fromEntries(Object.entries(r.researchCandidatePlans.plans||{}).map(([t,p])=>[t,compactPlan(p)]))};
 if(r.candidates)out.candidates=r.candidates.map(c=>({...pick(c,['tier','strategy','expiry','lotSize','gateScope','gates','blockers','executionAllowed']),
  ...(c.triggerObservation?{triggerObservation:pick(c.triggerObservation,['timingRule','status','shadowEntryReady','breakoutId','crossedAt','entryWindowEndsAt','entryBlocker'])}:{}),
  legs:compactLegs(c.legs)}));
 if(r.outcome)out.outcome=['OPPORTUNITY_QUICK_EXIT','OPPORTUNITY_TRIGGER_EXIT_V2','OPPORTUNITY_TIMING_LAB_OUTCOME'].includes(r.recordType)?pick(r.outcome,['status','reason','version','entry','lotSize','results',...(r.recordType==='OPPORTUNITY_TIMING_LAB_OUTCOME'?['exitIq']:[])])
  :{...pick(r.outcome,['status','reason','entryLegMarks']),horizonLegMarks:r.outcome.horizonLegMarks?.[60]?{60:r.outcome.horizonLegMarks[60]}:{}};
 return out;
}
// Insertion order. recorded_at is each record's OWN timestamp, so records routinely arrive "behind" a time cursor
// (an analysis stamped a few seconds earlier is written after a newer record). With a time cursor every such row
// forced a full re-read of the whole archive, about once a minute, which used up the database's monthly transfer.
// A per-row sequence number makes incremental reads exact. Added once, idempotently.
const sequenced=new WeakMap();
function ensureSequence(pool){
 if(!sequenced.has(pool))sequenced.set(pool,(async()=>{
  await pool.query('ALTER TABLE edge_evidence_v1 ADD COLUMN IF NOT EXISTS seq bigserial');
  await pool.query('CREATE INDEX IF NOT EXISTS edge_evidence_v1_seq ON edge_evidence_v1(seq)');
 })().catch(e=>{sequenced.delete(pool);throw e;}));
 return sequenced.get(pool);
}
const byTime=(a,b)=>a.at<b.at?-1:a.at>b.at?1:a.key<b.key?-1:a.key>b.key?1:0;
async function loadOpportunitySource(pool,previous=null,{onFetch=()=>{},maxRows=50000,maxBytes=32*1024*1024,strictLimit=false}={}){
 if(!pool)throw Error('REPORT_DATABASE_REQUIRED');
 await ensureSequence(pool);
 const client=await pool.connect();
 try{
  await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const count=await client.query('SELECT count(*)::int AS n FROM edge_evidence_v1 WHERE record_type = ANY($1::text[])',[TYPES]);
  const total=count.rows[0].n;
  if(strictLimit&&total>maxRows)throw Error('REPORT_SOURCE_LIMIT');
  const cols='SELECT record_key,recorded_at,seq,payload_gzip FROM edge_evidence_v1 WHERE record_type = ANY($1::text[])';
  // Every completed payload download is reported at once, so transfer stays visible even if the load later fails.
  const fetch=async(kind,sql,args)=>{const r=await client.query(sql,args);try{onFetch({kind,rows:r.rows.length,bytes:r.rows.reduce((a,x)=>a+(x.payload_gzip?.length||0),0)});}catch(_){}return r;};
  const sizeOf=record=>Buffer.byteLength(JSON.stringify(record));
  const yieldLoop=()=>new Promise(r=>setImmediate(r));
  const decodeRow=(r)=>{
   const buffer=gunzipSync(r.payload_gzip,{maxOutputLength:2*1024*1024});
   const projected=projectRecord(JSON.parse(buffer.toString('utf8')));
   return {rawBytes:buffer.length,byteLen:sizeOf(projected),entry:{key:r.record_key,at:new Date(r.recorded_at).toISOString(),seq:Number(r.seq),record:projected}};
  };
  const keysSql='SELECT record_key FROM edge_evidence_v1 WHERE record_type = ANY($1::text[])';
  let dropped=null;
  const prior=previous?.source?.cursor?.seq!==undefined&&Array.isArray(previous.entries)?previous.entries:null;
  const wasWindowed=previous?.source?.windowed===true;
  let incremental=!!prior,mode=incremental?'INCREMENTAL':'FULL',evidence={rows:[]};
  let entries=null,bytes=0,rawBytes=incremental?previous.source.rawBytesScanned:0,windowed=wasWindowed,omittedOldRows=wasWindowed?(previous.source.omittedOldRows||0):0;

  async function runChunkedWindowedFull(){
   // For huge live Postgres archives (>10k rows), read descending in chunks and stop once within byte/row budget.
   const pageLimit=5000,byteTarget=Math.max(1,Math.floor(maxBytes*0.85));
   let cursorSeq=Number.MAX_SAFE_INTEGER,accum=[],accumBytes=0,accumRaw=0,hitLimit=false,pages=0;
   while(true){
    const page=await fetch('FULL',cols+' AND seq<$2 ORDER BY seq DESC LIMIT $3',[TYPES,cursorSeq,pageLimit]);
    if(!page.rows.length)break;
    pages++;
    let minPageSeq=Infinity;
    for(let i=0;i<page.rows.length;i++){
     const r=page.rows[i],s=Number(r.seq);if(s<minPageSeq)minPageSeq=s;
     const decoded=decodeRow(r);accumRaw+=decoded.rawBytes;
     if(accum.length+1>maxRows||accumBytes+decoded.byteLen>byteTarget){hitLimit=true;break;}
     accum.push(decoded.entry);accumBytes+=decoded.byteLen;
     if((i+1)%250===0)await yieldLoop();
    }
    if(hitLimit||page.rows.length<pageLimit||!Number.isFinite(minPageSeq))break;
    cursorSeq=minPageSeq;
    await yieldLoop();
   }
   entries=accum.sort(byTime);bytes=accumBytes;rawBytes=accumRaw;
   windowed=hitLimit||entries.length<total;omittedOldRows=Math.max(0,total-entries.length);
  }

  const full=()=>fetch('FULL',cols+' ORDER BY seq LIMIT 50001',[TYPES]);

  if(incremental){
   const after=previous.source.cursor.seq;
   evidence=await fetch('INCREMENTAL',cols+' AND seq>$2 ORDER BY seq LIMIT 50001',[TYPES,after]);
   const expectedTotal=wasWindowed?((previous.source.archiveTotal??prior.length)+evidence.rows.length):(prior.length+evidence.rows.length);
   if(expectedTotal!==total){
    const fetched=new Set(evidence.rows.map(r=>r.record_key));const known=new Set(prior.map(e=>e.key));
    const reconcile=async(rows,complete)=>{
     if(complete&&!wasWindowed){const listed=new Set(rows.map(r=>r.record_key));removed=prior.filter(e=>!listed.has(e.key)).map(e=>e.key);}
     const missing=rows.map(r=>r.record_key).filter(k=>!known.has(k)&&!fetched.has(k));
     if(missing.length){const extra=await fetch('GAP_RECOVERY',cols+' AND record_key = ANY($2::text[])',[TYPES,missing]);evidence={rows:[...evidence.rows,...extra.rows]};for(const r of extra.rows)fetched.add(r.record_key);}
    };
    let removed=[];mode='GAP_RECOVERY';
    await reconcile((await client.query(keysSql+' AND seq>$2 AND seq<=$3',[TYPES,Math.max(0,after-5000),after])).rows,false);
    if(!wasWindowed){
     if(prior.length+evidence.rows.length!==total)await reconcile((await client.query(keysSql+' LIMIT 50001',[TYPES])).rows,true);
     if(removed.length)dropped=new Set(removed);
     if(prior.length-removed.length+evidence.rows.length!==total){incremental=false;mode='FULL';}
    }else if(total>maxRows*2&&evidence.rows.length===0){
     incremental=false;mode='FULL';
    }
   }
  }

  if(!incremental&&!strictLimit&&total>10000){
   await runChunkedWindowedFull();
  }else{
   if(!incremental)evidence=await full();
   if(strictLimit&&evidence.rows.length>maxRows)throw Error('REPORT_SOURCE_LIMIT');
   // Deleted rows leave the cache BEFORE new rows are counted against the size limit.
   const kept=!incremental?[]:dropped?prior.filter(e=>!dropped.has(e.key)):prior;
   bytes=!incremental?0:dropped?kept.reduce((a,e)=>a+sizeOf(e.record),0):previous.source.retainedBytes;
   const added=[];
   if(!incremental){
    // Decode newest-first so oversized archives trim oldest records instead of crashing.
    const rowsNewestFirst=[...evidence.rows].sort((a,b)=>Number(b.seq)-Number(a.seq));
    const bounded=[];
    for(let i=0;i<rowsNewestFirst.length;i++){
     const decoded=decodeRow(rowsNewestFirst[i]);rawBytes+=decoded.rawBytes;
     if(bounded.length+1>maxRows||bytes+decoded.byteLen>maxBytes){
      if(strictLimit)throw Error('REPORT_SOURCE_LIMIT');
      windowed=true;omittedOldRows=rowsNewestFirst.length-i;break;
     }
     bytes+=decoded.byteLen;bounded.push(decoded.entry);
     if((i+1)%250===0)await yieldLoop();
    }
    entries=bounded.sort(byTime);
   }else{
    for(let i=0;i<evidence.rows.length;i++){
     const decoded=decodeRow(evidence.rows[i]);rawBytes+=decoded.rawBytes;
     bytes+=decoded.byteLen;added.push(decoded.entry);
     if((i+1)%250===0)await yieldLoop();
    }
    const sorted=added.sort(byTime);
    entries=kept.length&&sorted.length&&byTime(sorted[0],kept.at(-1))<0?[...kept,...sorted].sort(byTime):[...kept,...sorted];
    if(entries.length>maxRows||bytes>maxBytes){
     if(strictLimit)throw Error('REPORT_SOURCE_LIMIT');
     windowed=true;
     while(entries.length>1&&(entries.length>maxRows||bytes>maxBytes)){
      const oldest=entries.shift();bytes-=sizeOf(oldest.record);omittedOldRows++;
     }
    }
   }
  }
  const records=entries.map(e=>e.record);
  if(!windowed&&records.length!==total)throw Error('REPORT_ARCHIVE_COUNT_MISMATCH');
  const ledger=await client.query("SELECT jsonb_build_object('brokerFills',coalesce(payload->'brokerFills','[]'::jsonb)) AS payload FROM edge_trade_ledger_v1 WHERE owner_id='owner'");
  if(!ledger.rows[0]?.payload)throw Error('REPORT_LEDGER_UNAVAILABLE');
  const snapshots=await client.query("SELECT id,jsonb_build_object('analysisAt',payload->'analysisAt','capturedAt',payload->'capturedAt','tier',payload->'tier','actualSignalTier',payload->'actualSignalTier','expiry',payload->'expiry','strategy',payload->'strategy','ruleSpec',jsonb_build_object('implementationHash',payload->'ruleSpec'->'implementationHash'),'selectedCandidate',payload->'selectedCandidate','selectedLegs',payload->'selectedLegs','authorization',payload->'authorization') AS payload FROM edge_trade_snapshots_v1 WHERE owner_id='owner' ORDER BY captured_at DESC,id DESC LIMIT 10000");
  const orderedSnapshots=snapshots.rows.slice().reverse();
  await client.query('COMMIT');
  const maxSeq=entries.reduce((m,e)=>Math.max(m,e.seq),incremental?previous.source.cursor.seq:0);
  const fetchedRows=evidence.rows.length||(windowed?entries.length:0);
  const result={records,ledger:ledger.rows[0].payload,snapshots:orderedSnapshots,
   source:{scope:windowed?'WINDOWED_LATEST':'PERSISTED_ARCHIVE',completeRead:!windowed,windowed,omittedOldRows,archiveTotal:total,
    evidenceRecords:records.length,savedSnapshots:orderedSnapshots.length,retainedBytes:bytes,rawBytesScanned:rawBytes,
    cursor:{seq:maxSeq},incrementalRead:incremental,readMode:mode,recordsFetched:fetchedRows,readAt:new Date().toISOString()}};
  Object.defineProperty(result,'entries',{value:entries,enumerable:false}); // carried to the next read, never reported
  return result;
 }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
}
module.exports={loadOpportunitySource,projectRecord,REPORT_BYTES_LIMIT:32*1024*1024};
