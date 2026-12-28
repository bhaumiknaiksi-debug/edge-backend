'use strict';
const assert=require('node:assert/strict');
const E=require('./sandboxEngine');
const {createSandboxService}=require('./sandboxService');
const {memoryStore}=require('./sandboxTestHelpers');
const at=s=>Date.parse(s);
const MON=at('2026-12-21T10:00:00+05:30');
let n=0;const rid=()=>'auto-arm-request-'+String(++n).padStart(4,'0');
const ready=(now=MON,broker='PAPER')=>{const s=E.initialState();s.broker=broker;E.recover(s,'boot');E.reconcile(s,[],[],now);return s;};

// A restarted, flat paper book arms itself; a new day re-arms.
{
  const s=ready();assert.equal(E.autoArm(s,MON),'AUTO_ARMED');assert.equal(s.armed,true);assert.equal(s.killed,false);assert.equal(s.armedDay,'2026-12-21');
  assert.equal(E.autoArm(s,MON),'ARMED');
  const next=MON+86400000;E.reconcile(s,[],[],next);assert.equal(E.autoArm(s,next),'AUTO_ARMED');assert.equal(s.armedDay,'2026-12-22');
  E.recover(s,'boot2');E.reconcile(s,[],[],next);assert.equal(E.autoArm(s,next),'AUTO_ARMED');
}
// STOP survives restarts and days until the owner taps Arm.
{
  const s=ready();E.control(s,'STOP',rid(),MON);E.recover(s,'b2');E.reconcile(s,[],[],MON);
  assert.equal(E.autoArm(s,MON),'STOPPED_BY_OWNER');assert.equal(s.armed,false);
  E.control(s,'ARM',rid(),MON);E.recover(s,'b3');E.reconcile(s,[],[],MON);assert.equal(E.autoArm(s,MON),'AUTO_ARMED');
}
// Never past a halt, never a non-paper broker, never outside the session, never on stale or non-flat books.
{
  const h=ready();h.haltReason='EXIT_ATTEMPTS_EXHAUSTED';assert.equal(E.autoArm(h,MON),'HALTED');assert.equal(h.haltReason,'EXIT_ATTEMPTS_EXHAUSTED');
  assert.equal(E.autoArm(ready(MON,'UPSTOX_SANDBOX'),MON),'PAPER_ONLY');
  for(const t of ['2026-12-21T09:14:00+05:30','2026-12-21T15:00:00+05:30','2026-12-26T10:00:00+05:30','2026-12-25T10:00:00+05:30','2027-01-26T10:00:00+05:30'])assert.equal(E.autoArm(ready(at(t)),at(t)),'OUTSIDE_SESSION');
  assert.equal(E.inSession(at('2027-01-26T10:00:00+05:30')),false);
  assert.equal(E.inSession(at('2027-01-01T10:00:00+05:30')),true);
  assert.equal(E.autoArm(ready(MON-11000),MON),'RECONCILIATION_STALE');
  const f=ready();f.trades.a={id:'a'};assert.equal(E.autoArm(f,MON),'NOT_FLAT');assert.equal(f.armed,false);
}
(async()=>{
  const make=(env,store)=>{const alerts=[];const service=createSandboxService({ownerToken:'owner-token-test',env:{EDGE_SANDBOX_EXECUTION_ENABLED:'true',...env},
    notify:(k)=>alerts.push(k),getContext:()=>({}),dependencies:{store,now:()=>MON,bootId:'one',idleTickMs:0,
    broker:{async getOrders(){return [];},async getPositions(){return [];}},quotes:{async get(){return {};}},catalog:{async get(){return null;},status:()=>({})}}});return {service,alerts};};
  const store=memoryStore(),on=make({},store);await on.service.tick();
  assert.equal((await store.read()).armed,true);assert.equal(on.service.status().autoArm,'AUTO_ARMED');assert.deepEqual(on.alerts,['AUTO_ARM:2026-12-21']);
  await on.service.tick();assert.equal(on.service.status().autoArm,'ARMED');assert.equal(on.alerts.length,1);
  // Armed and flat at the weekend: ticks are throttled, not run every time, and lastTickStartedAt stays <= lastTickAt.
  let clock=at('2026-12-26T10:00:00+05:30'),reads=0;const weekendStore=memoryStore({...E.initialState(),broker:'PAPER',armed:true,killed:false,armedDay:'2026-12-25'});
  const idle=createSandboxService({ownerToken:'owner-token-test',env:{EDGE_SANDBOX_EXECUTION_ENABLED:'true'},getContext:()=>({}),dependencies:{store:weekendStore,now:()=>clock,bootId:'one',
    broker:{async getOrders(){reads++;return [];},async getPositions(){return [];}},quotes:{async get(){return {};}},catalog:{async get(){return null;},status:()=>({})}}});
  await idle.tick();await weekendStore.mutate(s=>{s.armed=true;s.killed=false;});const after=reads;clock+=2000;await idle.tick();assert.equal(reads,after);
  assert.ok(Date.parse(idle.status().lastTickStartedAt)<=Date.parse(idle.status().lastTickAt),'idle skip must not leave lastTickStartedAt ahead of lastTickAt');
  const offStore=memoryStore(),off=make({EDGE_AUTO_ARM:'false'},offStore);await off.service.tick();
  assert.equal((await offStore.read()).armed,false);assert.equal(off.service.status().autoArm,'DISABLED');
  console.log('sandboxAutoArm PASS: restart and new-day re-arm, STOP and halts respected, paper only, session/holiday and flatness gates, off switch');
})().catch(e=>{console.error(e);process.exitCode=1;});
