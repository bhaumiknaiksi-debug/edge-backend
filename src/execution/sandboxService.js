'use strict';
const {randomUUID}=require('node:crypto');
const {readFileSync}=require('node:fs');
const path=require('node:path');
const engine=require('./sandboxEngine');
const exitIq=require('./exitIqPaper');
const {observeGuardian}=require('./guardianObservation');
const {evaluateGuardian,applyGuardian,freshGuardian}=require('./guardianEnforcement');
const {createSandboxStore}=require('./sandboxStore');
const {createSandbox}=require('./upstoxSandbox');
const {createPaperBroker,FILL_MODEL}=require('./paperBroker');
const {createCatalog}=require('./instrumentCatalog');
const {createMarketQuotes}=require('./marketQuotes');
const {timingSafeOwnerToken}=require('../notifications/edgeWebPush');
const {createClaudeAdvisor,buildSnapshot}=require('./claudeAdvisor');
const {rejectOwner}=require('../health/authThrottle');
function createSandboxService({pool,ownerToken,getContext=()=>({}),env=process.env,dependencies={},notify=()=>{},onPolicyChange=()=>{}}){
  const enabled=env.EDGE_SANDBOX_EXECUTION_ENABLED==='true';
  const monthlyEnabled=env.EDGE_MONTHLY_GUARDIAN_ENABLED==='true';
  const autopilotEnabled=env.EDGE_AUTOPILOT_PAPER_ENABLED==='true';
  const exitPolicy=env.EDGE_AUTOPILOT_EXIT_POLICY||exitIq.BASELINE;
  const exitPolicyValid=exitIq.POLICIES.includes(exitPolicy);
  // On unless switched off. engine.autoArm itself refuses every broker except PAPER.
  const autoArmEnabled=env.EDGE_AUTO_ARM!=='false';
  let autoArmState=autoArmEnabled?null:'DISABLED';
  const tokenValid=t=>typeof t==='string'&&!!t.trim()&&!/[\r\n]/.test(t);
  // PAPER (default): EDGE fills its own orders against live quotes. UPSTOX_SANDBOX only simulates order responses
  // and never fills, so it is kept only as an explicit opt-in for testing the order API itself.
  const brokerKind=env.EDGE_SANDBOX_BROKER==='UPSTOX_SANDBOX'?'UPSTOX_SANDBOX':'PAPER';
  const autopilotConfigured=exitPolicyValid&&autopilotEnabled&&monthlyEnabled&&brokerKind==='PAPER'&&env.EDGE_TIMING_LAB_ENABLED==='true'&&env.EDGE_IMPULSE_REAPER_ENABLED==='true';
  const reason=!enabled?'DISABLED':!ownerToken?'OWNER_AUTH_REQUIRED':!pool&&!dependencies.store?'DATABASE_REQUIRED':
    brokerKind==='UPSTOX_SANDBOX'&&!tokenValid(env.EDGE_UPSTOX_SANDBOX_TOKEN)&&!dependencies.broker?'SANDBOX_TOKEN_REQUIRED':
    !tokenValid(env.UPSTOX_ACCESS_TOKEN)&&!dependencies.quotes?'MARKET_DATA_TOKEN_REQUIRED':null;
  const now=dependencies.now||Date.now,bootId=dependencies.bootId||randomUUID();
  const store=reason?null:dependencies.store||createSandboxStore({pool});
  const catalog=reason?null:dependencies.catalog||createCatalog({now});
  const quoteSource=reason?null:dependencies.quotes||createMarketQuotes({token:env.UPSTOX_ACCESS_TOKEN,now});
  const broker=reason?null:dependencies.broker||(brokerKind==='PAPER'?createPaperBroker({pool,quotes:quoteSource,now}):createSandbox({token:env.EDGE_UPSTOX_SANDBOX_TOKEN}));
  // Optional Claude decision step. Without a key the CLAUDE_DECIDES_V1 mode simply never finds a decision.
  let advisor=null,advisorConfigError=null;
  if(!reason)try{advisor=dependencies.advisor||(tokenValid(env.ANTHROPIC_API_KEY)?createClaudeAdvisor({apiKey:env.ANTHROPIC_API_KEY,model:env.EDGE_CLAUDE_MODEL||undefined,now}):null);}
  catch(_){advisorConfigError='MODEL_CONFIG_INVALID';}
  let advice=null,advising=false,lastBucket=null,lastQuotes={},advisorTimer=null;
  const advisorStatus={lastDecisionAt:null,lastAction:null,lastTier:null,lastConfidence:null,lastReason:null,lastError:advisorConfigError,calls:0};
  const adviceFresh=time=>!!advice&&time-Date.parse(advice.decidedAt)<=90000&&time>=Date.parse(advice.decidedAt)-60000;
  // The analysis the executor sees, with the latest model decision attached alongside (never inside) EDGE's decision.
  const context=()=>{const c=getContext()||{};return c.analysis?{...c,analysis:{...c.analysis,claudeDecision:advice,autopilotBatch:autopilotConfigured?c.autopilotBatch:null}}:c;};
  let limitMode=null;
  let running=false,stopped=false,timer=null,lastError=reason,lastTickAt=null,lastEntryResult=null,brokerReads=null,positionBasis=null,tickCount=0,lastTickStartedAt=null,lastErrorAt=null;
  // A failed broker read while flat (no open trade, no working order) carries no exposure: entries pause
  // (reconciliation goes stale) and reads are retried for READ_GRACE_MS before halting. Auth failures and any
  // failure while exposed still halt at once.
  const readGraceMs=Number.isFinite(dependencies.readGraceMs)?dependencies.readGraceMs:60000;
  // While flat and either disarmed or outside the session, broker reads run every idleTickMs instead of every tick; still inside the 10s
  // reconciliation freshness that ARM requires.
  const hasExplicitIdleMs=Number.isFinite(dependencies.idleTickMs);
  const idleTickMs=hasExplicitIdleMs?dependencies.idleTickMs:5000;
  const offSessionIdleMs=hasExplicitIdleMs?idleTickMs:Math.max(idleTickMs,Number(env.EDGE_SANDBOX_OFF_SESSION_IDLE_MS)||30*60000);
  // The sandbox positions endpoint answers 404; after one, it is only re-probed every positionsRetryMs.
  const positionsRetryMs=Number.isFinite(dependencies.positionsRetryMs)?dependencies.positionsRetryMs:300000;
  let readFailingSince=null,lastReadFailure=null,lastCompletedAt=null,positionsMissingUntil=0,lastIdleSnapshot=null;
  const iso=t=>t===null?null:new Date(t).toISOString();
  // Keep the last failure visible after recovery, without exposing exception messages, tokens or payloads.
  let lastFailureDiagnostic=null, failureFingerprint=null;
  const safeErrorTypes=new Set(['Error','TypeError','ReferenceError','RangeError','SyntaxError','AbortError','TimeoutError','AggregateError','DatabaseError']);
  const safeErrorCodes=new Set(['ECONNRESET','ECONNREFUSED','ETIMEDOUT','EPIPE','ENOTFOUND','EAI_AGAIN','57P01','57P02','57P03','08003','08006','40001','40P01','53300','23505','23514','42P01','42703']);
  function recordTickFailure(e,stage,at){
    const diagnostic={at:iso(at),stage,
      errorType:safeErrorTypes.has(e?.name)?e.name:'UNKNOWN',
      errorCode:safeErrorCodes.has(e?.code)?e.code:null};
    lastFailureDiagnostic=diagnostic;
    const fingerprint=JSON.stringify([stage,diagnostic.errorType,diagnostic.errorCode]);
    if(fingerprint!==failureFingerprint){
      failureFingerprint=fingerprint;
      try{console.warn('[sandbox tick failure]',JSON.stringify(diagnostic));}catch(_){}
    }
  }
  const flat=s=>!Object.values(s.orders||{}).some(o=>!engine.terminal(o))&&!Object.values(s.trades||{}).some(t=>!t.closedAt);
  const publicStatus=()=>({version:'EDGE_SANDBOX_EXECUTION_V1',enabled,mode:'SANDBOX',broker:brokerKind,fillModel:brokerKind==='PAPER'?FILL_MODEL:'UPSTOX_SANDBOX_SIMULATED_RESPONSES',liveOrdersSupported:false,
    liveDecisionImpact:false,configured:!reason,reason:lastError,lastTickAt,lastEntryResult,brokerReads,positionBasis,tickCount,lastTickStartedAt,lastErrorAt,
    readFailingSince:iso(readFailingSince),lastReadFailure,lastFailureDiagnostic,readGraceSeconds:readGraceMs/1000,limitMode,advisorConfigured:!!advisor,monthlyGuardianEnabled:monthlyEnabled,autopilotConfigured,autopilotExitPolicy:exitPolicyValid?exitPolicy:null,autoArm:autoArmState});
  const clean=e=>/^[A-Z_]{3,80}$/.test(e?.message||'')?e.message:'SANDBOX_SERVICE_UNAVAILABLE';
  const human=x=>String(x||'').toLowerCase().replaceAll('_',' ');
  const send=(key,text)=>{try{notify(key,text);}catch(_){}};
  // Alerts on state transitions only. The first observation after a restart is a silent baseline.
  let seen=null;
  function watch(state){
    if(!state)return;
    const today=engine.day(now()),trades=Object.values(state.trades),orders=Object.values(state.orders);
    const snap={halt:state.haltReason||null,locked:state.lockedDays.includes(today),wouldLock:(state.wouldLockDays||[]).includes(today),
      wouldStreak:engine.recordOnly(state)&&engine.losingStreak(state,now())>=(state.policy.maxConsecutiveLosses||2),
      closed:new Set(trades.filter(t=>t.closedAt).map(t=>t.id)),filled:new Set(orders.filter(o=>o.kind==='ENTRY'&&o.filled>0).map(o=>o.tradeId))};
    if(seen){
      const open=trades.filter(t=>!t.closedAt).length;
      if(snap.halt&&snap.halt!==seen.halt)send('HALT:'+snap.halt+':'+today,'EDGE sandbox HALTED: '+human(snap.halt)+'. Open trades: '+open+'. New entries are disarmed; check the control page.');
      for(const id of snap.filled)if(!seen.filled.has(id)){
        const t=state.trades[id],e=orders.find(o=>o.tradeId===id&&o.kind==='ENTRY');
        if(t)send('FILL:'+id,'EDGE sandbox entry filled: '+(t.contractId||t.instrumentKey)+' x'+e.filled+' @ '+e.averagePrice+' (tier '+(t.tier||'A')+', '+human(t.entrySource||'AUTHORITATIVE_A')+'). Stop '+t.stop+', target '+t.target+'.'+
          (t.limitsWouldBlock?.length?' Loss limits would have blocked this entry ('+t.limitsWouldBlock.map(human).join(', ')+'); record-only mode, so it was taken.':''));
      }
      for(const id of snap.closed)if(!seen.closed.has(id)){
        const t=state.trades[id];
        if(t&&t.buys>0)send('CLOSE:'+id,'EDGE sandbox trade closed: '+(t.contractId||t.instrumentKey)+', exit '+human(t.exitReason||'closed')+', estimated net Rs '+t.netPnl+' (tier '+(t.tier||'A')+').'+
          (t.wouldHaveExited?' The daily loss limit would have closed it earlier at an estimated Rs '+t.wouldHaveExited.netPnl+'.':''));
      }
      if(snap.locked&&!seen.locked)send('LOCK:'+today,'EDGE sandbox paused for today: daily loss limit reached.');
      if(snap.wouldStreak&&!seen.wouldStreak)send('WOULD_STREAK:'+today,'EDGE paper: '+(state.policy.maxConsecutiveLosses||2)+' losing trades in a row would have paused trading today. Record-only mode, so trading continues.');
      if(snap.wouldLock&&!seen.wouldLock)send('WOULD_LOCK:'+today,'EDGE paper: the daily loss limit would have paused trading today. Record-only mode, so trading continues.');
    }
    seen=snap;
  }
  // Same candidate rules the planner used; re-checked just before any entry is sent.
  function currentAllowed(order,context,time,policy){
    const r=context.analysis,t=Date.parse(r?.timestamp),q=context.quotes?.[order.instrumentKey];
    if(!(Number.isFinite(t)&&t<=time&&time-t<=60000&&r?.market?.phase==='OPEN'))return false;
    const pick=engine.selectCandidate(policy,r,time);
    if(policy?.entryMode==='AUTOPILOT_PAPER_V1'&&(!autopilotConfigured||pick.identity!==order.autopilotEventId||q?.ask>pick.maxAsk||!Number.isFinite(q?.exchangeAt)||q.exchangeAt>time+1000||time-q.exchangeAt>10000||time>=order.entryDeadline))return false;
    return !pick.reason&&pick.strategy===order.strategy&&r.expiry===order.expiry&&
      pick.leg.instrumentKey===order.instrumentKey&&pick.leg.contractId===order.contractId&&
      !!q&&q.bid>0&&q.ask>=q.bid&&(q.ask-q.bid)/q.ask<=0.025&&q.receivedAt<=time&&time-q.receivedAt<=10000;
  }
  async function tick(force=false){
    if(reason||running||stopped)return publicStatus();running=true;
    let stage='IDLE_STATE_READ';
    try{
      const inSession=engine.inSession(now());
      const throttleMs=inSession?idleTickMs:offSessionIdleMs;
      if(!force&&throttleMs>0&&lastCompletedAt!==null&&now()-lastCompletedAt<throttleMs){
        if(!inSession&&!hasExplicitIdleMs&&lastIdleSnapshot?.flat)return publicStatus();
        const idle=await store.read().catch(()=>null);
        // Auto-arm leaves the book armed overnight and at weekends, so outside the session it idles too.
        if(idle){
          lastIdleSnapshot={armed:!!idle.armed,flat:flat(idle)};
          if((!idle.armed||!inSession)&&lastIdleSnapshot.flat)return publicStatus();
        }
      }
      tickCount++;lastTickStartedAt=new Date(now()).toISOString();
      stage='ACQUIRE_LEASE';
      const time=now();
      const lease=await store.mutate(s=>{
        if(s.lease&&s.lease.owner!==bootId&&s.lease.until>time)return false;
        engine.recover(s,bootId);engine.adoptBroker(s,brokerKind,time);s.lease={owner:bootId,until:time+30000};return true;
      });
      if(!lease.result){lastError='ANOTHER_WORKER_ACTIVE';return publicStatus();}
      stage='SELECT_CANDIDATE';
      const analysis=context().analysis,selected=engine.selectCandidate(lease.state.policy,analysis,time);
      const instrumentKey=selected.leg?.instrumentKey||analysis?.decision?.tradeLegs?.buyLeg?.instrumentKey;
      const keys=Object.values(lease.state.trades).filter(t=>!t.closedAt).map(t=>t.instrumentKey);
      if(instrumentKey)keys.push(instrumentKey);
      let readAt;
      stage='READ_BROKER_AND_MARKET';
      const [brokerState,quotes,meta]=await Promise.all([
        (()=>{
          const skipPositions=now()<positionsMissingUntil;
          const missing=()=>{const e=Error('SANDBOX_READ_UNAVAILABLE');e.httpStatus=404;return Promise.reject(e);};
          return Promise.allSettled([broker.getOrders(),skipPositions?missing():broker.getPositions()]).then(results=>{
          const describe=r=>r.status==='fulfilled'?{ok:true}:{ok:false,httpStatus:Number.isInteger(r.reason?.httpStatus)&&r.reason.httpStatus>=100&&r.reason.httpStatus<=599?r.reason.httpStatus:null};
          brokerReads={orders:describe(results[0]),positions:describe(results[1])};
          if(results[1].status==='fulfilled')positionsMissingUntil=0;
          else if(results[1].reason?.httpStatus===404&&!skipPositions)positionsMissingUntil=now()+positionsRetryMs;
          if(results[0].status==='rejected'||(results[1].status==='rejected'&&results[1].reason?.httpStatus!==404)){
            lastReadFailure={at:new Date(now()).toISOString(),...brokerReads};
            const error=Error('SANDBOX_READ_UNAVAILABLE');
            error.auth=[brokerReads.orders.httpStatus,brokerReads.positions.httpStatus].some(c=>c===401||c===403);
            throw error;
          }
          readFailingSince=null;
          readAt=now();return [results[0].value,results[1].status==='fulfilled'?results[1].value:null];
          });
        })(),
        quoteSource.get(keys).catch(()=>({})),catalog.get(instrumentKey).catch(()=>null)]);
      const [book,positions]=brokerState;
      if(stopped)return publicStatus();
      lastQuotes=quotes||{};
      stage='RECONCILE_AND_PLAN';
      const view={...context(),quotes};
      const prepared=await store.mutate((s,archived)=>{
        if(s.lease?.owner!==bootId||s.lease.until<=now())return null;
        engine.reconcile(s,book,positions,readAt,{positionBasis:positions===null?'SANDBOX_ORDER_BOOK_DERIVED':'BROKER_POSITIONS'});
        const guardian=monthlyEnabled?applyGuardian(s,evaluateGuardian({state:s,archived,quotes:view.quotes||{},now:now(),quantities:engine.quantities})):null;
        engine.archiveClosed(s,now());
        if(s.policy.entryMode==='CLAUDE_DECIDES_V1'&&advice?.action==='EXIT'&&advice.tradeId&&adviceFresh(now()))engine.requestModelExit(s,advice.tradeId,now());
        engine.manage(s,view.quotes||{},now());
        if(autoArmEnabled)autoArmState=s.policy.entryMode==='AUTOPILOT_PAPER_V1'&&!autopilotConfigured?'AUTOPILOT_CONFIGURATION_REQUIRED':
          monthlyEnabled&&!guardian?.ok?'GUARDIAN_NOT_OK':engine.autoArm(s,now());
        const planKey=engine.selectCandidate(s.policy,view.analysis,now()).leg?.instrumentKey||view.analysis?.decision?.tradeLegs?.buyLeg?.instrumentKey;
        const previousEntryResult=lastEntryResult;
        lastEntryResult=engine.planEntry(s,view.analysis,view.quotes?.[planKey],meta,now(),guardian,exitPolicy);
        if(lastEntryResult==='LOSING_STREAK_LOCK'&&previousEntryResult!=='LOSING_STREAK_LOCK')send('STREAK:'+engine.day(now()),'EDGE sandbox paused for today: '+(s.policy.maxConsecutiveLosses||2)+' losing trades in a row.');
        const pending=Object.values(s.orders).find(o=>o.kind==='ENTRY'&&o.state==='QUEUED');
        return engine.claim(s,now(),(!monthlyEnabled||guardian?.ok&&freshGuardian(s,now()))&&(!pending||currentAllowed(pending,{...context(),quotes},now(),s.policy)));
      },{guardianSnapshot:monthlyEnabled});
      stage='STATE_NOTIFICATION';
      lastIdleSnapshot={armed:!!prepared.state.armed,flat:flat(prepared.state)};
      positionBasis=prepared.state.positionBasis;limitMode=prepared.state.policy.limitMode||'ENFORCE';watch(prepared.state);
      if(autoArmState==='AUTO_ARMED')send('AUTO_ARM:'+engine.day(now()),'EDGE paper trading auto-armed. Tap Stop on the control page to keep it off.');
      const action=prepared.result;
      if(action){
        if(action.action==='PLACE'&&action.order.kind==='ENTRY'){
          stage='REVALIDATE_ENTRY';
          const allowed=await store.mutate(s=>{
            if(s.killed||!s.armed||stopped||s.lease?.owner!==bootId||s.lease.until<=now()||(monthlyEnabled&&!freshGuardian(s,now()))||!currentAllowed(action.order,{...context(),quotes},now(),s.policy)){
              s.orders[action.order.id].state='EXPIRED';return false;
            }return true;
          });
          if(!allowed.result)return publicStatus();
        }
        // No network request runs inside a DB transaction. Persistent SUBMITTING prevents duplicate claims.
        stage='BROKER_ACTION';
        const result=action.action==='CANCEL'?await broker.cancel(action.order.orderId):await broker.placeOrder(action.order);
        stage='PERSIST_BROKER_RESULT';
        await store.mutate(s=>{if(s.lease?.owner===bootId)engine.finish(s,action,result);});
      }
      lastError=null;failureFingerprint=null;lastTickAt=new Date(now()).toISOString();lastCompletedAt=now();
    }catch(e){
      const failedAt=now();
      lastError=clean(e);lastErrorAt=new Date(failedAt).toISOString();lastCompletedAt=null;
      try{recordTickFailure(e,stage,failedAt);}catch(_){} // diagnostics must never interrupt the existing halt path
      const transientRead=lastError==='SANDBOX_READ_UNAVAILABLE'&&!e?.auth;
      if(transientRead&&readFailingSince===null)readFailingSince=failedAt;
      const withinGrace=transientRead&&failedAt-readFailingSince<readGraceMs;
      if(store){
        const emergency=await store.mutate(s=>{
          if(s.lease?.owner!==bootId)return null;
          if(withinGrace&&flat(s))return null; // no exposure: retry next tick, entries stay paused by stale reconciliation
          engine.halt(s,lastError);s.reconciledAt=null;return engine.claimEmergencyCancel(s,now());
        }).catch(()=>null);
        watch(emergency?.state);
        if(emergency?.result){
          const result=await broker.cancel(emergency.result.order.orderId).catch(()=>({state:'UNCERTAIN'}));
          await store.mutate(s=>{if(s.lease?.owner===bootId)engine.finish(s,emergency.result,result);}).catch(()=>{});
        }
      }
    }finally{running=false;}
    return publicStatus();
  }
  // Asks Claude once per completed 5-minute candle while armed in CLAUDE_DECIDES_V1 (entries 09:30-15:00, exits until 15:15).
  async function advise(){
    if(reason||!advisor||advising||stopped)return null;
    const time=now(),ist=new Date(time+19800000),minutes=ist.getUTCHours()*60+ist.getUTCMinutes(),today=ist.toISOString().slice(0,10);
    const analysis=getContext()?.analysis,at=Date.parse(analysis?.timestamp);
    if(analysis?.market?.phase!=='OPEN'||minutes<570||minutes>=915||!(time-at<=60000))return null;
    const bucket=today+'|'+Math.floor(minutes/5),bucketStart=Date.parse(today+'T00:00:00+05:30')+Math.floor(minutes/5)*300000;
    if(bucket===lastBucket||!(at>=bucketStart))return null; // decide on an analysis taken after this candle opened
    advising=true;
    try{
      const state=await store.read();
      if(state.policy?.entryMode!=='CLAUDE_DECIDES_V1'||!state.armed||state.killed||state.haltReason)return null;
      const open=Object.values(state.trades).find(t=>!t.closedAt);
      if(!open&&minutes>=900)return null;
      lastBucket=bucket;
      const snapshot=buildSnapshot(analysis,state,{now:time,quotes:lastQuotes,expiryBucket:engine.expiryBucket(analysis.expiry,today)});
      advisorStatus.calls++;
      const decision=await advisor.decide(snapshot);
      const plan=analysis.decision?.researchCandidatePlans?.plans?.[decision.tier];
      advice={...decision,decidedAt:new Date(now()).toISOString(),analysisTimestamp:analysis.timestamp,bucket,model:advisor.model||null,
        instrumentKey:decision.action==='BUY'?plan?.legs?.buyLeg?.instrumentKey||null:null,tradeId:open?.id||null};
      Object.assign(advisorStatus,{lastDecisionAt:advice.decidedAt,lastAction:advice.action,lastTier:advice.tier,lastConfidence:advice.confidence,lastReason:advice.reason,lastError:null});
      // Bounded audit trail of every decision, including SKIPs, for later comparison against outcomes.
      const record={at:advice.decidedAt,bucket,action:advice.action,tier:advice.tier,stopUnderlying:advice.stopUnderlying,confidence:advice.confidence,
        reason:advice.reason,spot:snapshot.spot,expiryBucket:snapshot.expiryBucket,tradeId:advice.tradeId,model:advice.model};
      // Recent decisions stay in state for the page; every decision is also archived permanently, in the same write.
      await store.mutate(s=>{s.modelDecisions=[...(s.modelDecisions||[]),record].slice(-60);
        (s.archiveQueue||=[]).push({id:'decision:'+bucket+':'+advice.decidedAt,kind:'DECISION',payload:{...record,snapshot}});});
      return advice;
    }catch(e){advisorStatus.lastError=clean(e);return null;}
    finally{advising=false;}
  }
  // Realized sandbox results by entry tier, decision source and days-to-expiry bucket.
  function tierSummary(state,archived=[]){
    const groups={byEntryTier:{},bySource:{},byExpiryBucket:{},bySourceAndExpiry:{}};
    const add=(group,key,t)=>{const row=groups[group][key]||={trades:0,wins:0,losses:0,netPnl:0};
      row.trades++;row.netPnl=Math.round((row.netPnl+t.netPnl)*100)/100;if(t.netPnl>0)row.wins++;else if(t.netPnl<0)row.losses++;};
    const all=[...archived.map(a=>a?.trade).filter(Boolean),...Object.values(state.trades)];
    for(const t of all){
      if(!t.closedAt||!(t.buys>0))continue;
      const source=t.entrySource||'AUTHORITATIVE_A',bucket=t.expiryBucket||'UNKNOWN';
      add('byEntryTier',t.tier||'A',t);add('bySource',source,t);add('byExpiryBucket',bucket,t);add('bySourceAndExpiry',source+' · '+bucket,t);
    }
    return {basis:'BROKER_FILLS_MINUS_ESTIMATED_FRICTION',...groups,limits:{mode:state.policy?.limitMode||'ENFORCE',...engine.limitSummary(all)}};
  }
  function start(){if(reason||timer)return;stopped=false;timer=setInterval(()=>{void tick();},2000);timer.unref?.();void tick();
    if(advisor){advisorTimer=setInterval(()=>{void advise();},10000);advisorTimer.unref?.();}}
  function stop(){stopped=true;if(timer)clearInterval(timer);timer=null;if(advisorTimer)clearInterval(advisorTimer);advisorTimer=null;}
  function routes(app){
    const base='/api/v1/execution/sandbox';
    for(const [suffix,file,type] of [['/control','control.html','html'],['/control.js','control.js','js'],['/control.css','control.css','css']])app.get(base+suffix,(_req,res)=>{
      res.set('Cache-Control','no-store');res.set('X-Content-Type-Options','nosniff');res.set('Referrer-Policy','no-referrer');
      res.set('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'");
      res.type(type).send(readFileSync(path.join(__dirname,file),'utf8'));
    });
    app.get(base+'/status',(_req,res)=>{res.set('Cache-Control','no-store');res.json(publicStatus());});
    const guard=fn=>async(req,res)=>{
      res.set('Cache-Control','no-store');
      if(rejectOwner(req,res,{ownerToken,compare:timingSafeOwnerToken,throttle:dependencies.throttle}))return;
      if(reason)return res.status(503).json({error:reason});
      try{await fn(req,res);}catch(e){res.status(409).json({error:clean(e)});}
    };
    // Owner-only observation; this does not alter the executor or permit entries.
    app.get(base+'/guardian',guard(async(_req,res)=>{
      if(!store.readGuardianSnapshot)return res.status(503).json({error:'GUARDIAN_SNAPSHOT_UNAVAILABLE'});
      const snapshot=await store.readGuardianSnapshot();
      res.json({...observeGuardian({...snapshot,now:now()}),
        enforcementConfigured:monthlyEnabled,
        persistedRiskState:snapshot.state.monthlyGuardian??null,
        riskStateFresh:monthlyEnabled&&freshGuardian(snapshot.state,now()),
        // Realized-only observation is not itself proof of current mark or enforcement health.
        enforced:false});
    }));
    app.get(base+'/decisions',guard(async(req,res)=>{
      const limit=Math.min(5000,Math.max(1,parseInt(req.query.limit,10)||500));
      res.json({decisions:store.readArchive?await store.readArchive('DECISION',limit):[]});
    }));
    app.get(base,guard(async(_req,res)=>{const state=await store.read(),archived=store.readArchive?await store.readArchive('TRADE'):[];
      res.json({status:publicStatus(),state,history:{archivedTrades:state.archivedTrades||0,archivedPnl:state.archivedPnl||0},tierSummary:tierSummary(state,archived),advisor:{configured:!!advisor,model:advisor?.model||null,...advisorStatus},catalog:catalog.status()});}));
    app.post(base+'/resolve',guard(async(req,res)=>{
      if(req.body?.confirmSandbox!==true)return res.status(400).json({error:'SANDBOX_CONFIRMATION_REQUIRED'});
      lastIdleSnapshot=null;
      const updated=await store.mutate(s=>engine.resolveTrade(s,req.body||{},now()));
      const t=updated.state.trades[req.body.tradeId];res.json({mode:'SANDBOX',tradeId:t.id,closedAt:t.closedAt,netPnl:t.netPnl,pnlBasis:t.pnlBasis,liveOrdersSupported:false});
    }));
    app.post(base+'/policy',guard(async(req,res)=>{
      if(req.body?.confirmSandbox!==true)return res.status(400).json({error:'SANDBOX_CONFIRMATION_REQUIRED'});
      lastIdleSnapshot=null;
      const updated=await store.mutate(s=>engine.configurePolicy(s,req.body||{},now()));
      const p=updated.state.policy;
      // The signal engine sizes with these limits: tell it now, before the response, so no approval outlives the change.
      try{onPolicyChange(p);}catch(_){}
      res.json({mode:'SANDBOX',policy:p,dailyLossGoalRatio:p.dailyLoss/(p.dailyGoal||1000),liveOrdersSupported:false});
    }));
    for(const [path,operation] of [['arm','ARM'],['stop','STOP'],['ack-halt','ACK_HALT']])app.post(base+'/'+path,guard(async(req,res)=>{
      if(req.body?.confirmSandbox!==true)return res.status(400).json({error:'SANDBOX_CONFIRMATION_REQUIRED'});
      lastIdleSnapshot=null;
      if(operation==='ACK_HALT'&&!lastError&&(!lastTickAt||now()-Date.parse(lastTickAt)>10000)&&!running){
        await tick(true).catch(()=>{});
      }
      const updated=await store.mutate((s,archived)=>{
        if(operation==='ARM'&&s.policy.entryMode==='AUTOPILOT_PAPER_V1'&&!autopilotConfigured)throw Error('AUTOPILOT_CONFIGURATION_REQUIRED');
        if(operation==='ACK_HALT'&&(lastError||!lastTickAt||now()-Date.parse(lastTickAt)>10000))throw Error('FRESH_WORKER_CHECK_REQUIRED');
        if(monthlyEnabled&&['ARM','ACK_HALT'].includes(operation)){
          const guardian=evaluateGuardian({state:s,archived,quotes:{},now:now(),quantities:engine.quantities});
          if(!guardian.ok)throw Error(guardian.reason);
          applyGuardian(s,guardian);
        }
        return engine.control(s,operation,req.body.requestId,now());
      },{guardianSnapshot:monthlyEnabled&&['ARM','ACK_HALT'].includes(operation)});
      lastIdleSnapshot={armed:!!updated.state.armed,flat:flat(updated.state)};
      res.json({mode:'SANDBOX',armed:updated.state.armed,killed:updated.state.killed,liveOrdersSupported:false});
    }));
  }
  return {start,stop,tick,advise,routes,status:publicStatus};
}
module.exports={createSandboxService};
