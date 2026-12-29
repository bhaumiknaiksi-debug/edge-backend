'use strict';
const { createShadowTiming, buildReadinessView } = require('./engine/shadowTiming');
const evaluateShadowTiming = createShadowTiming();
const { createShadowTimingV3, v3Enabled } = require('./engine/shadowTimingV3');
const evaluateShadowTimingV3 = createShadowTimingV3();
// V3 replaces V2 only when both flags are on. Default (unset) keeps V2 exactly as before.
const SHADOW_TIMING_V3 = v3Enabled(process.env);

const { buildMarketFeatures } = require('./engine/marketFeatureEngine');
const { classifyRegime } = require('./engine/regimeEngine');
const { selectStrategy } = require('./engine/strategyEngine');
const { qualifySetup } = require('./engine/setupEngine');
const { scanSetups } = require('./engine/setupScanner');
const { fetchMarketContext } = require('./data/marketContext');
const { classifyOptionChainFlow } = require('./engine/optionFlowEngine');
const { buildEntryPlan } = require('./engine/entryEngine');
const { buildRiskPlan } = require('./engine/riskEngine');
const { buildManagementPlan } = require('./engine/managementEngine');
const { buildPositionPlan } = require('./engine/positionSizingEngine');
const { buildDecisionOrchestration } = require('./engine/decisionOrchestrator');
const { buildSignalTier } = require('./engine/signalTier');
const { buildResearchCandidatePlans } = require('./engine/candidatePlanEngine');
const { buildGammaConcentration } = require('./engine/gammaConcentration');
const { buildOptionExecutionIntelligence } = require('./engine/optionExecutionIntelligence');
const { buildVolatilityContext } = require('./engine/volatilityEngine');
const { evidenceKey } = require('./evidence/evidenceEngine');
const { buildRuleSpec } = require('./evidence/signalRecording');
const { createDecisionRecorder } = require('./evidence/decisionRecorder');
const { createDatabase, pingDatabase, withDbRetry, ensureRuntimeIndexes, queryDatabaseSize } = require('./storage/database');
const { createShadowEvents, quotesFromChain } = require('./evidence/shadowEvents');
const { createPostgresEvidenceStore } = require('./evidence/postgresEvidenceStore');
const { createLedger } = require('./trading/ledger');
const { createTradeSnapshots } = require('./trading/tradeSnapshots');
const { buildTradePlans } = require('./trading/readOnlyTradePlanner');
const { createEvidenceStore } = require('./evidence/evidenceStore');
const { setupFeatureTags, setupEvidenceKey } = require('./evidence/setupEvidence');
const { createOutcomeHarvester } = require('./evidence/outcomeHarvester');
const { createResearchCandidateHarvester } = require('./evidence/researchCandidateHarvester');
const { buildEvidenceIntelligence } = require('./evidence/evidenceIntelligence');
const { createEvidenceArchive } = require('./evidence/evidenceArchive');
const { buildWebPush } = require('./notifications/edgeWebPush');
const { buildTelegram } = require('./notifications/edgeTelegram');
const { createSandboxService } = require('./execution/sandboxService');
const { createSandboxStore } = require('./execution/sandboxStore');
const { createOwnerLimits } = require('./execution/ownerLimits');
const { createKeepAlive } = require('./health/keepAlive');
const { createFreeTierQuotaMonitor } = require('./health/freeTierQuota');
const { createOpportunityResearch } = require('./research/opportunityService');
const { dashboardAvailability, isLiveDataFresh } = require('./health/marketFreshness');
const { nextMarketOpenIST } = require('./health/marketClock');
const { registerEvidenceMonitoring } = require('./evidence/evidenceMonitoring');
const { buildSignalFunnel } = require('./evidence/signalFunnel');
const { buildPriceActionResearch } = require('./evidence/priceActionResearch');

const http = require('http');
const https = require('https');
const express = require('express');

const app = express();
app.use(express.json());
const edgeWebPush = buildWebPush(process.env,{stillApproved:result=>ownerLimits.servable(result)});
const dataPool = createDatabase();
let edgeTelegram = null;
const freeTierQuota = createFreeTierQuotaMonitor({
  onWarning: w => edgeTelegram?.alert?.('QUOTA:' + w.key + ':' + w.month, 'EDGE free-tier ' + w.level + ': ' + w.detail + '.')
});
edgeTelegram = buildTelegram({pool:dataPool,getMarketPhase,isTradingDay,getCurrentResult:()=>ownerLimits.approvedOnly(lastResult)});
// One set of limits: the owner's saved sandbox policy, read straight from the database (not via the sandbox worker).
// A change invalidates cached and in-flight approvals through the same epoch as ledger changes.
const invalidateApprovals = () => { ledgerEpoch++; lastResult = null; lastFetchTime = 0; };
const ownerLimitsStore = dataPool ? createSandboxStore({pool:dataPool}) : null;
const ownerLimits = createOwnerLimits({read:async()=>{ if(!ownerLimitsStore) throw new Error('NO_DATABASE'); return ownerLimitsStore.read(); },onChange:()=>invalidateApprovals()});
const sandboxExecution = createSandboxService({pool:dataPool,ownerToken:process.env.EDGE_PUSH_OWNER_TOKEN,getContext:()=>({analysis:ownerLimits.approvedOnly(lastResult),autopilotBatch:opportunityResearch.autopilotSnapshot()}),onPolicyChange:policy=>ownerLimits.set(policy),
  notify:(key,text)=>edgeTelegram.alert(key,text)}); // edgeTelegram is defined below; only called after startup
const shadowEvents = createShadowEvents({pool:dataPool,enabled:process.env.EDGE_SHADOW_EVENTS_ENABLED === 'true'});
let ledgerEpoch = 0;
const ledger = createLedger({getLimits:()=>ownerLimits.get(),getPlan:()=>{const lastResult_=ownerLimits.approvedOnly(lastResult);return lastResult_?{timestamp:lastResult_.timestamp,strategy:lastResult_.decision?.strategy,entry:lastResult_.decision?.entry,risk:lastResult_.decision?.risk,position:lastResult_.decision?.position,orchestration:lastResult_.decision?.orchestration}:null;},pool:dataPool,ownerToken:process.env.EDGE_PUSH_OWNER_TOKEN,onChange:()=>{ledgerEpoch++;lastResult=null;lastFetchTime=0;},onBrokerImport:()=>tradeSnapshots.reconcile()});

const ALLOWED_ORIGINS = (process.env.EDGE_ALLOWED_ORIGINS || 'https://edge-backend-mbcs.vercel.app,http://localhost:3000,capacitor://localhost,http://localhost')
  .split(',').map(s => s.trim()).filter(Boolean);
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.indexOf(origin) >= 0) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// Web Push routes must be registered AFTER CORS middleware for iPhone PWA access.
edgeWebPush.routes(app);
edgeTelegram.routes(app);
sandboxExecution.routes(app);
// Free-tier keep-alive: requests this service's own public URL so the host does not idle it (EDGE_KEEPALIVE).
const keepAlive = createKeepAlive();
ledger.routes(app);
// Capture only the unchanged, backend-generated candidate plan; never change execution gates.
const tradeSnapshots = createTradeSnapshots({app,pool:dataPool,ownerToken:process.env.EDGE_PUSH_OWNER_TOKEN,getAnalysis:()=>ownerLimits.approvedOnly(lastResult)});

const PORT = process.env.PORT || 10000;
const UPSTOX_TOKEN = process.env.UPSTOX_ACCESS_TOKEN || '';
let tokenExpired = false;

// NIFTY 50 lot size (65 from Jan 2026 expiries, per NSE Oct 2025 circular). Update here if NSE revises it.
const NIFTY_LOT_SIZE = 65;
// Owner policy (29 Oct 2026): he trades one option strike at a time with about Rs 10,000, never spreads or condors.
// Fixed in code, not an env setting, so the signal rule fingerprint changes with it and evidence stays separated.
const SINGLE_STRIKE_ONLY = true;
const MONTHS_SHORT = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];

// Format "2026-06-09" -> "09 JUN" (broker display style)
function formatExpiryShort(isoDate) {
  if (!isoDate || isoDate.length < 10) return '';
  const yyyy = isoDate.slice(0, 4);
  const mm = parseInt(isoDate.slice(5, 7), 10);
  const dd = isoDate.slice(8, 10);
  if (!mm || mm < 1 || mm > 12) return '';
  return dd + ' ' + MONTHS_SHORT[mm - 1];
}

// Build broker-style contract ID, e.g. "NIFTY 09 JUN 23600 PE"
function buildContractId(expiryDate, strike, optionType) {
  return 'NIFTY ' + formatExpiryShort(expiryDate) + ' ' + strike + ' ' + optionType;
}

// Convert NIFTY points to rupees per lot
function pointsToRupees(points) {
  return Math.round(parseFloat(points) * NIFTY_LOT_SIZE);
}

const STRATEGY_NAMES = {
  BEAR_CALL_SPREAD: 'Bear Call Spread',
  BULL_PUT_SPREAD: 'Bull Put Spread',
  LONG_CALL: 'Long Call',
  LONG_PUT: 'Long Put',
  BULL_CALL_SPREAD: 'Bull Call Spread',
  BEAR_PUT_SPREAD: 'Bear Put Spread',
  IRON_CONDOR: 'Iron Condor',
  WAIT: 'standing aside'
};

// --- In-memory state ---
let lastResult = null;
let lastFetchTime = null;
let fetchErrorCount = 0;
let lastError = null;

// History ring buffer - last N successful polls for session grading
const HISTORY_LIMIT = 500;
const history = [];
// The full archive remains in Postgres; a small restored working set prevents heap exhaustion.
const EVIDENCE_LIMIT = Math.max(50,Math.min(2000,Number.parseInt(process.env.EDGE_EVIDENCE_MEMORY_LIMIT||'250',10)||250));
const LIGHTWEIGHT_EVIDENCE = process.env.EDGE_EVIDENCE_MODE === 'lightweight';
const localEvidenceStore = createEvidenceStore({ limit: EVIDENCE_LIMIT });
const evidenceStore = dataPool ? createPostgresEvidenceStore({pool:dataPool,limit:EVIDENCE_LIMIT,quotaMonitor:freeTierQuota}) : localEvidenceStore;
const evidenceSnapshots = dataPool ? [] : localEvidenceStore.load();
let evidenceInitialized = false;
const evidenceArchive = createEvidenceArchive();
const decisionRecorder = createDecisionRecorder({
  store: evidenceStore,
  lightweight: LIGHTWEIGHT_EVIDENCE,
  onObservationAppended: observed => {
    evidenceSnapshots.push(observed);
    if (evidenceSnapshots.length > EVIDENCE_LIMIT) evidenceSnapshots.shift();
  }
});
const outcomeHarvester = createOutcomeHarvester({ store: evidenceStore, snapshots: evidenceSnapshots, token: UPSTOX_TOKEN });
const researchCandidateHarvester = createResearchCandidateHarvester({ store: evidenceStore, snapshots: evidenceSnapshots, token: UPSTOX_TOKEN });
const opportunityResearch = createOpportunityResearch({pool:dataPool,store:evidenceStore,ownerToken:process.env.EDGE_PUSH_OWNER_TOKEN,
  token:UPSTOX_TOKEN,enabled:process.env.EDGE_OPPORTUNITY_REPORTS_ENABLED==='true',quotaMonitor:freeTierQuota});
opportunityResearch.routes(app);

// --- Market hours ---
// NSE F&O regular market: 09:15-15:40 IST; F&O pre-open: 09:00-09:15 IST.
// Holiday list is for the 2026 F&O calendar published by NSE.
const { DEFAULT_NSE_HOLIDAYS: NSE_FO_HOLIDAYS_2026, calendarDteIST } = require('./health/marketClock');

function getMarketPhase() {
  const now = new Date();
  const ist = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  const day = ist.getDay();
  const h = ist.getHours();
  const m = ist.getMinutes();
  const mins = h * 60 + m;
  const iso = ist.getFullYear() + '-' + String(ist.getMonth() + 1).padStart(2, '0') + '-' + String(ist.getDate()).padStart(2, '0');
  if (day === 0 || day === 6 || NSE_FO_HOLIDAYS_2026.has(iso)) return 'CLOSED';
  if (mins >= 540 && mins < 555) return 'PRE_OPEN';
  if (mins >= 555 && mins < 940) return 'OPEN';
  return 'CLOSED';
}

function isTradingDay(time = Date.now()) {
  const ms = Number(time);
  const ist = new Date((Number.isFinite(ms) ? ms : Date.now()) + 19800000);
  return ist.getUTCDay() !== 0 && ist.getUTCDay() !== 6 && !NSE_FO_HOLIDAYS_2026.has(ist.toISOString().slice(0, 10));
}

function getMinutesRemainingIST() {
  if (getMarketPhase() !== 'OPEN') return 0;
  const now = new Date();
  const ist = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  const mins = ist.getHours() * 60 + ist.getMinutes();
  return Math.max(0, 940 - mins); // 15:40 IST close
}

function getNextOpenIST() {
  return nextMarketOpenIST(new Date(), NSE_FO_HOLIDAYS_2026);
}

// --- Upstox: get nearest expiry ---
function fetchUpstoxExpiries() {
  freeTierQuota.recordUpstoxCall();
  return new Promise((resolve, reject) => {
    const url = new URL('https://api.upstox.com/v2/option/contract');
    url.searchParams.set('instrument_key', 'NSE_INDEX|Nifty 50');
    const req = https.request(url, {
      method: 'GET',
      headers: {
        'Authorization': 'Bearer ' + UPSTOX_TOKEN,
        'Accept': 'application/json'
      }
    }, (res) => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => {
        if (res.statusCode === 401) { tokenExpired = true; return reject(new Error('TOKEN_EXPIRED')); }
        try {
          const parsed = JSON.parse(data);
          if (parsed.status === 'error') return reject(new Error(JSON.stringify(parsed.errors)));
          tokenExpired = false;
          const contracts = parsed.data || [];
          const expiries = [...new Set(contracts.map(c => c.expiry).filter(Boolean))];
          expiries.sort();
          resolve(expiries);
        } catch (e) { reject(e); }
      });
    });
    req.setTimeout(10000, () => { req.destroy(new Error('Upstox expiry request timed out')); });
    req.on('error', reject);
    req.end();
  });
}

// --- Upstox: fetch option chain ---
function fetchUpstoxChain(expiryDate) {
  freeTierQuota.recordUpstoxCall();
  return new Promise((resolve, reject) => {
    const url = new URL('https://api.upstox.com/v2/option/chain');
    url.searchParams.set('instrument_key', 'NSE_INDEX|Nifty 50');
    url.searchParams.set('expiry_date', expiryDate);
    const req = https.request(url, {
      method: 'GET',
      headers: {
        'Authorization': 'Bearer ' + UPSTOX_TOKEN,
        'Accept': 'application/json'
      }
    }, (res) => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => {
        if (res.statusCode === 401) { tokenExpired = true; return reject(new Error('TOKEN_EXPIRED')); }
        try {
          const parsed = JSON.parse(data);
          if (parsed.status === 'error') return reject(new Error(JSON.stringify(parsed.errors)));
          tokenExpired = false;
          resolve(parsed.data || []);
        } catch (e) { reject(e); }
      });
    });
    req.setTimeout(10000, () => { req.destroy(new Error('Upstox chain request timed out')); });
    req.on('error', reject);
    req.end();
  });
}

// --- IV regime ---
function classifyIV(avgIV) {
  if (avgIV < 12) return 'LOW';
  if (avgIV <= 20) return 'NORMAL';
  return 'HIGH';
}

// --- Decision engine ---
function analyse(chain, expiryDate, marketContext = null) {
  if (!chain || chain.length === 0) return null;

  // spot price: Upstox returns underlying_spot_price on each row; fallback to LTP-parity ATM
  let spot = chain[0]?.underlying_spot_price || 0;
  if (!spot) {
    const atmByParity = chain.reduce((best, s) => {
      const diff = Math.abs((s.call_options?.market_data?.ltp || 0) - (s.put_options?.market_data?.ltp || 0));
      return (!best || diff < best.diff) ? { strike: s.strike_price, diff } : best;
    }, null);
    spot = atmByParity?.strike || chain[Math.floor(chain.length / 2)].strike_price;
  }

  // totals
  let totalCEOI = 0, totalPEOI = 0;
  const strikes = [];

  for (const s of chain) {
    const ce = s.call_options;
    const pe = s.put_options;
    const ceOI = ce?.market_data?.oi || 0;
    const peOI = pe?.market_data?.oi || 0;
    const ceLTP = ce?.market_data?.ltp || 0;
    const peLTP = pe?.market_data?.ltp || 0;
    const ceDelta = ce?.option_greeks?.delta || 0;
    const peDelta = pe?.option_greeks?.delta || 0;
    const ceIV = ce?.option_greeks?.iv || 0;
    const peIV = pe?.option_greeks?.iv || 0;
    const ceTheta = ce?.option_greeks?.theta || 0;
    const peTheta = pe?.option_greeks?.theta || 0;
    const ceVega = ce?.option_greeks?.vega || 0;
    const ceGamma = ce?.option_greeks?.gamma || 0;
    const peGamma = pe?.option_greeks?.gamma || 0;
    const ceBid = ce?.market_data?.bid_price || 0;
    const ceAsk = ce?.market_data?.ask_price || 0;
    const peBid = pe?.market_data?.bid_price || 0;
    const peAsk = pe?.market_data?.ask_price || 0;
    const ceSpread = ceAsk - ceBid;
    const peSpread = peAsk - peBid;

    totalCEOI += ceOI;
    totalPEOI += peOI;

    strikes.push({
      strike: s.strike_price,
      pcr: s.pcr || (peOI / (ceOI || 1)),
      ceOI, peOI, ceLTP, peLTP,
      ceBid, ceAsk, peBid, peAsk,
      ceDelta, peDelta,
      ceIV, peIV, ceTheta, peTheta,
      ceVega, ceGamma, peGamma,
      ceSpread, peSpread,
      cePrevOI: ce?.market_data?.prev_oi || 0,
      pePrevOI: pe?.market_data?.prev_oi || 0,
      ceOIChange: ceOI - (ce?.market_data?.prev_oi || 0),
      peOIChange: peOI - (pe?.market_data?.prev_oi || 0),
      ceClosePrice: ce?.market_data?.close_price || 0,
      peClosePrice: pe?.market_data?.close_price || 0,
      ceVolume: ce?.market_data?.volume || 0,
      peVolume: pe?.market_data?.volume || 0,
      ceInstrumentKey: ce?.instrument_key || null,
      peInstrumentKey: pe?.instrument_key || null,
    });
  }

  // Full-chain OI totals retained for display. Volatility regime is computed only after ATM is known.

  // ATM index
  const atmIndex = strikes.reduce((best, s, i) => {
    const d = Math.abs(s.strike - spot);
    return d < best.d ? { i, d } : best;
  }, { i: 0, d: Infinity }).i;

  // Smart PCR --- ATM +/- 7 strikes only (filters deep-OTM hedging noise)
  const WINDOW = 7;
  const lo = Math.max(0, atmIndex - WINDOW);
  const hi = Math.min(strikes.length - 1, atmIndex + WINDOW);
  let windowCEOI = 0, windowPEOI = 0;
  for (let i = lo; i <= hi; i++) { windowCEOI += strikes[i].ceOI; windowPEOI += strikes[i].peOI; }
  const pcr = windowPEOI / (windowCEOI || 1);

  const atm = strikes[atmIndex];

  // Robust near-ATM IV: full-chain means are easily distorted by illiquid/deep OTM strikes.
  // Use ATM +/-2 strikes, discard implausible values, and take the median.
  const ivWindow = strikes.slice(Math.max(0, atmIndex - 2), Math.min(strikes.length, atmIndex + 3));
  const nearAtmIVs = [];
  for (const row of ivWindow) {
    if (Number.isFinite(row.ceIV) && row.ceIV >= 1 && row.ceIV <= 150) nearAtmIVs.push(row.ceIV);
    if (Number.isFinite(row.peIV) && row.peIV >= 1 && row.peIV <= 150) nearAtmIVs.push(row.peIV);
  }
  nearAtmIVs.sort((a,b)=>a-b);
  const mid = Math.floor(nearAtmIVs.length/2);
  const nearAtmIV = nearAtmIVs.length
    ? (nearAtmIVs.length % 2 ? nearAtmIVs[mid] : (nearAtmIVs[mid-1] + nearAtmIVs[mid]) / 2)
    : ((atm.ceIV > 0 && atm.peIV > 0) ? (atm.ceIV + atm.peIV) / 2 : (atm.ceIV || atm.peIV || 15));
  const avgIV = nearAtmIV;
  const ivRegime = classifyIV(nearAtmIV);
  const support = strikes[Math.max(0, atmIndex - 3)];
  const resistance = strikes[Math.min(strikes.length - 1, atmIndex + 3)];

  // Alpha strikes --- top 3 by combined OI
  const alphas = [...strikes]
    .sort((a, b) => (b.ceOI + b.peOI) - (a.ceOI + a.peOI))
    .slice(0, 3);

  // Max pain
  let maxPain = atm.strike;
  let minLoss = Infinity;
  for (const pivot of strikes) {
    let totalLoss = 0;
    for (const s of strikes) {
      if (pivot.strike > s.strike) totalLoss += (pivot.strike - s.strike) * s.ceOI;
      if (pivot.strike < s.strike) totalLoss += (s.strike - pivot.strike) * s.peOI;
    }
    if (totalLoss < minLoss) { minLoss = totalLoss; maxPain = pivot.strike; }
  }

  // OI change (buildup detection)
  const ceBuildup = strikes.filter(s => s.ceOI > s.cePrevOI && s.ceLTP > 0);
  const peBuildup = strikes.filter(s => s.peOI > s.pePrevOI && s.peLTP > 0);

  // --- Weighted bias scoring ---
  // Step 1: directional sub-scores (range roughly -80..+80 combined)
  const oiScore = pcr > 1.3 ? 30 : pcr > 1.0 ? 15 : pcr > 0.7 ? 0 : pcr > 0.5 ? -15 : -30;
  const pcrScore = Math.max(-25, Math.min(25, (pcr - 1.0) * 50));
  const pricePct = (spot - maxPain) / maxPain * 100;
  const priceScore = pricePct > 1 ? 25 : pricePct > 0 ? 10 : pricePct > -1 ? -10 : -25;

  const directionalScore = oiScore + pcrScore + priceScore;

  // Step 2: IV state - does the regime CONFIRM, CONTRADICT, or stay NEUTRAL to direction?
  //   HIGH IV + bearish lean -> CONFIRMS (fear validates bearish)
  //   HIGH IV + bullish lean -> CONTRADICTS (rally into fear is suspect)
  //   LOW IV  + bullish lean -> CONFIRMS (calm validates bullish)
  //   LOW IV  + bearish lean -> CONTRADICTS (selling into calm is suspect)
  //   Otherwise NEUTRAL
  let ivState = 'NEUTRAL';
  if (ivRegime === 'HIGH' && directionalScore <= -5) ivState = 'CONFIRMS';
  else if (ivRegime === 'HIGH' && directionalScore >= 5) ivState = 'CONTRADICTS';
  else if (ivRegime === 'LOW'  && directionalScore >= 5) ivState = 'CONFIRMS';
  else if (ivRegime === 'LOW'  && directionalScore <= -5) ivState = 'CONTRADICTS';

  // Step 3: coherence - how many of the active sub-signals agree on direction?
  const subSignals = [oiScore, pcrScore, priceScore];
  const activeSubs = subSignals.filter(s => Math.abs(s) > 2);
  const allAligned = activeSubs.length > 0 &&
    activeSubs.every(s => Math.sign(s) === Math.sign(directionalScore));

  // Confidence (0..100): magnitude + coherence bonus + IV alignment bonus
  let legacyConfidence = Math.abs(directionalScore);
  if (allAligned && activeSubs.length >= 2) legacyConfidence += 15;
  if (allAligned && activeSubs.length === 3) legacyConfidence += 10;
  if (ivState === 'CONFIRMS') legacyConfidence += 15;
  if (ivState === 'CONTRADICTS') legacyConfidence -= 15;
  legacyConfidence = Math.round(Math.max(0, Math.min(100, legacyConfidence)));

  // Bias direction: directionalScore scaled by IV state (confirm boosts, contradict dampens)
  const biasScore = ivState === 'CONFIRMS' ? directionalScore * 1.3
                  : ivState === 'CONTRADICTS' ? directionalScore * 0.7
                  : directionalScore;
  const totalScore = biasScore;

  let legacyBias, legacyBiasLabel;
  if (totalScore >= 30) { legacyBias = 'BULLISH'; legacyBiasLabel = 'Bullish'; }
  else if (totalScore >= 10) { legacyBias = 'MILD_BULLISH'; legacyBiasLabel = 'Mild Bullish'; }
  else if (totalScore > -10) { legacyBias = 'NEUTRAL'; legacyBiasLabel = 'Neutral'; }
  else if (totalScore > -30) { legacyBias = 'MILD_BEARISH'; legacyBiasLabel = 'Mild Bearish'; }
  else { legacyBias = 'BEARISH'; legacyBiasLabel = 'Bearish'; }

  // --- Inferred option flow ---
  // Upstox exposes previous-session close and previous OI for each option contract.
  // The classifier deliberately labels this as inferred/probable flow, not participant intent.
  const optionFlow = classifyOptionChainFlow(strikes, marketContext?.sessionChangePct ?? null);

  // --- vNext regime → strategy pipeline ---
  // Keep the legacy factor calculations above for explainability/backward compatibility,
  // but make the new regime engine authoritative for direction and strategy expression.
  const marketFeatures = buildMarketFeatures({
    spot,
    strikes,
    maxPain,
    avgIV,
    ivRegime,
    atmIndex,
    windowSize: WINDOW,
    sessionChangePct: marketContext?.sessionChangePct ?? null,
    trend5mPct: marketContext?.trend5mPct ?? null,
    trend15mPct: marketContext?.trend15mPct ?? null,
    trend30mPct: marketContext?.trend30mPct ?? null,
    futures: marketContext?.futures ?? null,
    optionFlow
  });
  const regime = classifyRegime(marketFeatures);
  const preliminaryExpectedMove = atm.ceLTP + atm.peLTP;
  const volatility = buildVolatilityContext({
    avgIV: nearAtmIV, atm, spot,
    dte: Math.max(1, calendarDteIST(expiryDate) ?? 1),
    indiaVix: marketContext?.indiaVix ?? null,
    expectedMovePoints: preliminaryExpectedMove
  });
  const strategyPick = selectStrategy(regime, ivRegime, volatility, { singleStrikeOnly: SINGLE_STRIKE_ONLY });
  let strategy = strategyPick.name;
  let strategyReason = strategyPick.reason;

  const biasMap = {
    STRONG_BULLISH: 'BULLISH',
    BULLISH: 'BULLISH',
    MILD_BULLISH: 'MILD_BULLISH',
    NEUTRAL: 'NEUTRAL',
    MILD_BEARISH: 'MILD_BEARISH',
    BEARISH: 'BEARISH',
    STRONG_BEARISH: 'BEARISH'
  };
  const bias = biasMap[regime.direction] || 'NEUTRAL';
  const biasLabel = regime.label;
  const confidence = regime.confidence;

  // --- Delta-based strike selection (with tiered fallback for low liquidity / high IV) ---
  // SELL leg: near-OTM, delta 0.20-0.35 (collects meaningful premium)
  // BUY leg for credit spreads: deeper OTM, delta 0.05-0.20 (cheap protection further from spot)
  // BUY leg for debit (long) strategies: near-ATM, delta 0.40-0.60 (directional bet)
  function spreadOk(spread, ltp, tier) {
    if (tier === 1) return spread < 5;
    if (tier === 2) return spread < Math.max(15, ltp * 0.02);
    return true; // tier 3
  }
  function selectStrikes(role /* 'sell' | 'protect' | 'directional' */, optionType /* 'CE' | 'PE' */) {
    const bandsByRole = {
      sell:        [[0.20, 0.35], [0.15, 0.40], [0.10, 0.45]],
      protect:     [[0.05, 0.20], [0.03, 0.25], [0.01, 0.30]],
      directional: [[0.40, 0.60], [0.35, 0.65], [0.30, 0.70]],
    };
    const bands = bandsByRole[role];
    for (let tier = 1; tier <= 3; tier++) {
      const [lo, hi] = bands[tier - 1];
      const matches = strikes.filter(s => {
        const delta = optionType === 'CE' ? s.ceDelta : Math.abs(s.peDelta);
        const spread = optionType === 'CE' ? s.ceSpread : s.peSpread;
        const ltp = optionType === 'CE' ? s.ceLTP : s.peLTP;
        return delta >= lo && delta <= hi && ltp > 0 && spreadOk(spread, ltp, tier);
      });
      if (matches.length) return { matches, tier };
    }
    return { matches: [], tier: 0 };
  }
  const sellCESel    = selectStrikes('sell',        'CE'); // bear call spread short leg
  const protectCESel = selectStrikes('protect',     'CE'); // bear call spread long leg
  const sellPESel    = selectStrikes('sell',        'PE'); // bull put spread short leg
  const protectPESel = selectStrikes('protect',     'PE'); // bull put spread long leg
  const buyCESel     = selectStrikes('directional', 'CE'); // long call
  const buyPESel     = selectStrikes('directional', 'PE'); // long put
  const sellCEStrikes    = sellCESel.matches;
  const protectCEStrikes = protectCESel.matches;
  const sellPEStrikes    = sellPESel.matches;
  const protectPEStrikes = protectPESel.matches;
  const buyCEStrikes     = buyCESel.matches;
  const buyPEStrikes     = buyPESel.matches;
  function liquidityTagFor(tiers) {
    const worst = Math.max(...tiers.filter(t => t > 0));
    if (worst === 1) return 'TIGHT';
    if (worst === 2) return 'ACCEPTABLE';
    return 'LIMITED';
  }

  // --- Risk metrics per strategy ---
  let tradeLegs = null;

  if (strategy === 'BEAR_CALL_SPREAD' && sellCEStrikes.length && protectCEStrikes.length) {
    // SELL near-OTM CE + BUY further-OTM CE for protection
    const sellLeg = sellCEStrikes.sort((a, b) => a.strike - b.strike)[0];
    const buyLeg = protectCEStrikes.filter(s => s.strike > sellLeg.strike).sort((a, b) => a.strike - b.strike)[0];
    if (buyLeg) {
      const netCredit = sellLeg.ceLTP - buyLeg.ceLTP;
      const maxProfit = netCredit;
      const maxLoss = (buyLeg.strike - sellLeg.strike) - netCredit;
      const breakeven = sellLeg.strike + netCredit;
      const rrr = maxLoss > 0 ? (maxProfit / maxLoss).toFixed(2) : 'N/A';
      const pop = Math.round((1 - sellLeg.ceDelta) * 100);
      tradeLegs = {
        sellLeg: { contractId: buildContractId(expiryDate, sellLeg.strike, 'CE'), instrumentKey: sellLeg.ceInstrumentKey, strike: sellLeg.strike, premium: sellLeg.ceLTP.toFixed(2), bid: sellLeg.ceBid, ask: sellLeg.ceAsk, type: 'CE' },
        buyLeg:  { contractId: buildContractId(expiryDate, buyLeg.strike,  'CE'), instrumentKey: buyLeg.ceInstrumentKey, strike: buyLeg.strike,  premium: buyLeg.ceLTP.toFixed(2), bid: buyLeg.ceBid, ask: buyLeg.ceAsk, type: 'CE' },
        netCredit: netCredit.toFixed(2),     netCreditRupees: pointsToRupees(netCredit),
        maxProfit: maxProfit.toFixed(2),     maxProfitRupees: pointsToRupees(maxProfit),
        maxLoss:   maxLoss.toFixed(2),       maxLossRupees:   pointsToRupees(maxLoss),
        breakeven: breakeven.toFixed(0),
        rrr, pop,
        lotSize: NIFTY_LOT_SIZE,
        liquidity: liquidityTagFor([sellCESel.tier, protectCESel.tier])
      };
    }
  } else if (strategy === 'BULL_PUT_SPREAD' && sellPEStrikes.length && protectPEStrikes.length) {
    // SELL near-OTM PE + BUY further-OTM PE for protection
    const sellLeg = sellPEStrikes.sort((a, b) => b.strike - a.strike)[0];
    const buyLeg = protectPEStrikes.filter(s => s.strike < sellLeg.strike).sort((a, b) => b.strike - a.strike)[0];
    if (buyLeg) {
      const netCredit = sellLeg.peLTP - buyLeg.peLTP;
      const maxProfit = netCredit;
      const maxLoss = (sellLeg.strike - buyLeg.strike) - netCredit;
      const breakeven = sellLeg.strike - netCredit;
      const rrr = maxLoss > 0 ? (maxProfit / maxLoss).toFixed(2) : 'N/A';
      const pop = Math.round((1 - Math.abs(sellLeg.peDelta)) * 100);
      tradeLegs = {
        sellLeg: { contractId: buildContractId(expiryDate, sellLeg.strike, 'PE'), instrumentKey: sellLeg.peInstrumentKey, strike: sellLeg.strike, premium: sellLeg.peLTP.toFixed(2), bid: sellLeg.peBid, ask: sellLeg.peAsk, type: 'PE' },
        buyLeg:  { contractId: buildContractId(expiryDate, buyLeg.strike,  'PE'), instrumentKey: buyLeg.peInstrumentKey, strike: buyLeg.strike,  premium: buyLeg.peLTP.toFixed(2),  bid: buyLeg.peBid, ask: buyLeg.peAsk, type: 'PE' },
        netCredit: netCredit.toFixed(2),     netCreditRupees: pointsToRupees(netCredit),
        maxProfit: maxProfit.toFixed(2),     maxProfitRupees: pointsToRupees(maxProfit),
        maxLoss:   maxLoss.toFixed(2),       maxLossRupees:   pointsToRupees(maxLoss),
        breakeven: breakeven.toFixed(0),
        rrr, pop,
        lotSize: NIFTY_LOT_SIZE,
        liquidity: liquidityTagFor([sellPESel.tier, protectPESel.tier])
      };
    }
  } else if (strategy === 'BULL_CALL_SPREAD' && buyCEStrikes.length && sellCEStrikes.length) {
    const buyLeg = buyCEStrikes.sort((a,b)=>Math.abs(a.ceDelta-0.50)-Math.abs(b.ceDelta-0.50))[0];
    const sellLeg = sellCEStrikes.filter(s=>s.strike>buyLeg.strike).sort((a,b)=>a.strike-b.strike)[0];
    if (sellLeg) {
      const netDebit=buyLeg.ceLTP-sellLeg.ceLTP, width=sellLeg.strike-buyLeg.strike;
      const maxProfit=Math.max(0,width-netDebit);
      tradeLegs={
        buyLeg:{contractId:buildContractId(expiryDate,buyLeg.strike,'CE'),instrumentKey:buyLeg.ceInstrumentKey,strike:buyLeg.strike,premium:buyLeg.ceLTP.toFixed(2),bid:buyLeg.ceBid,ask:buyLeg.ceAsk,type:'CE'},
        sellLeg:{contractId:buildContractId(expiryDate,sellLeg.strike,'CE'),instrumentKey:sellLeg.ceInstrumentKey,strike:sellLeg.strike,premium:sellLeg.ceLTP.toFixed(2),bid:sellLeg.ceBid,ask:sellLeg.ceAsk,type:'CE'},
        netDebit:netDebit.toFixed(2),netDebitRupees:pointsToRupees(netDebit),maxLoss:netDebit.toFixed(2),maxLossRupees:pointsToRupees(netDebit),
        maxProfit:maxProfit.toFixed(2),maxProfitRupees:pointsToRupees(maxProfit),
        breakeven:(buyLeg.strike+netDebit).toFixed(0),rrr:netDebit>0?(maxProfit/netDebit).toFixed(2):'N/A',lotSize:NIFTY_LOT_SIZE,
        liquidity:liquidityTagFor([buyCESel.tier,sellCESel.tier])
      };
    }
  } else if (strategy === 'BEAR_PUT_SPREAD' && buyPEStrikes.length && sellPEStrikes.length) {
    const buyLeg=buyPEStrikes.sort((a,b)=>Math.abs(Math.abs(a.peDelta)-0.50)-Math.abs(Math.abs(b.peDelta)-0.50))[0];
    const sellLeg=sellPEStrikes.filter(s=>s.strike<buyLeg.strike).sort((a,b)=>b.strike-a.strike)[0];
    if (sellLeg) {
      const netDebit=buyLeg.peLTP-sellLeg.peLTP, width=buyLeg.strike-sellLeg.strike;
      const maxProfit=Math.max(0,width-netDebit);
      tradeLegs={
        buyLeg:{contractId:buildContractId(expiryDate,buyLeg.strike,'PE'),instrumentKey:buyLeg.peInstrumentKey,strike:buyLeg.strike,premium:buyLeg.peLTP.toFixed(2),bid:buyLeg.peBid,ask:buyLeg.peAsk,type:'PE'},
        sellLeg:{contractId:buildContractId(expiryDate,sellLeg.strike,'PE'),instrumentKey:sellLeg.peInstrumentKey,strike:sellLeg.strike,premium:sellLeg.peLTP.toFixed(2),bid:sellLeg.peBid,ask:sellLeg.peAsk,type:'PE'},
        netDebit:netDebit.toFixed(2),netDebitRupees:pointsToRupees(netDebit),maxLoss:netDebit.toFixed(2),maxLossRupees:pointsToRupees(netDebit),
        maxProfit:maxProfit.toFixed(2),maxProfitRupees:pointsToRupees(maxProfit),
        breakeven:(buyLeg.strike-netDebit).toFixed(0),rrr:netDebit>0?(maxProfit/netDebit).toFixed(2):'N/A',lotSize:NIFTY_LOT_SIZE,
        liquidity:liquidityTagFor([buyPESel.tier,sellPESel.tier])
      };
    }
  } else if (strategy === 'LONG_CALL' && buyCEStrikes.length) {
    const leg = buyCEStrikes.sort((a, b) => Math.abs(a.ceDelta - 0.50) - Math.abs(b.ceDelta - 0.50))[0];
    tradeLegs = {
      buyLeg: { contractId: buildContractId(expiryDate, leg.strike, 'CE'), instrumentKey: leg.ceInstrumentKey, strike: leg.strike, premium: leg.ceLTP.toFixed(2), bid: leg.ceBid, ask: leg.ceAsk, type: 'CE' },
      legDelta: leg.ceDelta,
      maxProfit: 'Unlimited',  maxProfitRupees: 'Unlimited',
      maxLoss: leg.ceLTP.toFixed(2),  maxLossRupees: pointsToRupees(leg.ceLTP),
      breakeven: (leg.strike + leg.ceLTP).toFixed(0),
      rrr: 'Unlimited', pop: Math.round(leg.ceDelta * 100),
      lotSize: NIFTY_LOT_SIZE,
      liquidity: liquidityTagFor([buyCESel.tier])
    };
  } else if (strategy === 'LONG_PUT' && buyPEStrikes.length) {
    const leg = buyPEStrikes.sort((a, b) => Math.abs(Math.abs(a.peDelta) - 0.50) - Math.abs(Math.abs(b.peDelta) - 0.50))[0];
    tradeLegs = {
      buyLeg: { contractId: buildContractId(expiryDate, leg.strike, 'PE'), instrumentKey: leg.peInstrumentKey, strike: leg.strike, premium: leg.peLTP.toFixed(2), bid: leg.peBid, ask: leg.peAsk, type: 'PE' },
      legDelta: Math.abs(leg.peDelta),
      maxProfit: (leg.strike - leg.peLTP).toFixed(2),  maxProfitRupees: pointsToRupees(leg.strike - leg.peLTP),
      maxLoss: leg.peLTP.toFixed(2),                   maxLossRupees: pointsToRupees(leg.peLTP),
      breakeven: (leg.strike - leg.peLTP).toFixed(0),
      rrr: 'High', pop: Math.round(Math.abs(leg.peDelta) * 100),
      lotSize: NIFTY_LOT_SIZE,
      liquidity: liquidityTagFor([buyPESel.tier])
    };
  } else if (strategy === 'IRON_CONDOR' && sellCEStrikes.length && protectCEStrikes.length && sellPEStrikes.length && protectPEStrikes.length) {
    const ceShort = sellCEStrikes.sort((a, b) => a.strike - b.strike)[0];
    const ceLong  = protectCEStrikes.filter(s => s.strike > ceShort.strike).sort((a, b) => a.strike - b.strike)[0];
    const peShort = sellPEStrikes.sort((a, b) => b.strike - a.strike)[0];
    const peLong  = protectPEStrikes.filter(s => s.strike < peShort.strike).sort((a, b) => b.strike - a.strike)[0];
    if (ceLong && peLong) {
      const callCredit = ceShort.ceLTP - ceLong.ceLTP;
      const putCredit  = peShort.peLTP - peLong.peLTP;
      const netCredit  = callCredit + putCredit;
      const callWidth  = ceLong.strike - ceShort.strike;
      const putWidth   = peShort.strike - peLong.strike;
      const maxLoss    = Math.max(callWidth, putWidth) - netCredit;
      const breakevenHigh = ceShort.strike + netCredit;
      const breakevenLow  = peShort.strike - netCredit;
      const rrr = maxLoss > 0 ? (netCredit / maxLoss).toFixed(2) : 'N/A';
      const pop = Math.round(Math.max(0, Math.min(100, (1 - ceShort.ceDelta - Math.abs(peShort.peDelta)) * 100)));
      tradeLegs = {
        ceShort: { contractId: buildContractId(expiryDate, ceShort.strike, 'CE'), instrumentKey: ceShort.ceInstrumentKey, strike: ceShort.strike, premium: ceShort.ceLTP.toFixed(2), bid: ceShort.ceBid, ask: ceShort.ceAsk, type: 'CE' },
        ceLong:  { contractId: buildContractId(expiryDate, ceLong.strike,  'CE'), instrumentKey: ceLong.ceInstrumentKey, strike: ceLong.strike,  premium: ceLong.ceLTP.toFixed(2), bid: ceLong.ceBid, ask: ceLong.ceAsk, type: 'CE' },
        peShort: { contractId: buildContractId(expiryDate, peShort.strike, 'PE'), instrumentKey: peShort.peInstrumentKey, strike: peShort.strike, premium: peShort.peLTP.toFixed(2), bid: peShort.peBid, ask: peShort.peAsk, type: 'PE' },
        peLong:  { contractId: buildContractId(expiryDate, peLong.strike,  'PE'), instrumentKey: peLong.peInstrumentKey, strike: peLong.strike,  premium: peLong.peLTP.toFixed(2), bid: peLong.peBid, ask: peLong.peAsk, type: 'PE' },
        netCredit: netCredit.toFixed(2),  netCreditRupees: pointsToRupees(netCredit),
        maxProfit: netCredit.toFixed(2),  maxProfitRupees: pointsToRupees(netCredit),
        maxLoss:   maxLoss.toFixed(2),    maxLossRupees:   pointsToRupees(maxLoss),
        breakevenLow:  breakevenLow.toFixed(0),
        breakevenHigh: breakevenHigh.toFixed(0),
        rrr, pop,
        lotSize: NIFTY_LOT_SIZE,
        liquidity: liquidityTagFor([sellCESel.tier, protectCESel.tier, sellPESel.tier, protectPESel.tier])
      };
    }
  }

  // Setup is deliberately evaluated after the real legs exist.
  const setup = qualifySetup({
    regime,
    strategy,
    tradeLegs,
    marketPhase: getMarketPhase()
  });

  // --- Smart warnings ---
  const warnings = [];
  if (pcr < 0.5) warnings.push('PCR < 0.5 - possible reversal, avoid fresh shorts');
  if (pcr > 1.5) warnings.push('PCR > 1.5 - extreme bullish positioning, watch for unwinding');
  if (ivRegime === 'HIGH') warnings.push('High IV - prefer selling strategies');
  if (ivRegime === 'LOW') warnings.push('Low IV - prefer buying strategies');
  const distToSupport = ((spot - support.strike) / spot * 100).toFixed(1);
  if (parseFloat(distToSupport) < 0.5) warnings.push('Near support - avoid fresh shorts');
  const distToResistance = ((resistance.strike - spot) / spot * 100).toFixed(1);
  if (parseFloat(distToResistance) < 0.5) warnings.push('Near resistance - avoid fresh longs');

  // DTE
  const dte = calendarDteIST(expiryDate) ?? 0;

  // Max pain advisory
  const spotToMaxPain = Math.abs(spot - maxPain) / spot * 100;
  const useMaxPain = dte <= 2 && spotToMaxPain < 1;

  // OI writing zones
  const ceWritingZone = strikes.filter(s => s.strike > spot).sort((a, b) => b.ceOI - a.ceOI).slice(0, 2).map(s => s.strike);
  const peWritingZone = strikes.filter(s => s.strike < spot).sort((a, b) => b.peOI - a.peOI).slice(0, 2).map(s => s.strike);

  // --- Expected move (approx 1 SD to expiry, from ATM straddle price) ---
  const expectedMovePts = Math.round(atm.ceLTP + atm.peLTP);
  const emLow = Math.round(spot - expectedMovePts);
  const emHigh = Math.round(spot + expectedMovePts);
  let strikeSafety = null;
  if (tradeLegs) {
    if (tradeLegs.ceShort && tradeLegs.peShort) {
      strikeSafety = {
        ceShort: { strike: tradeLegs.ceShort.strike, outsideEM: tradeLegs.ceShort.strike >= emHigh },
        peShort: { strike: tradeLegs.peShort.strike, outsideEM: tradeLegs.peShort.strike <= emLow }
      };
    } else if (tradeLegs.sellLeg) {
      const sl = tradeLegs.sellLeg;
      strikeSafety = { sellLeg: { strike: sl.strike, outsideEM: sl.type === 'CE' ? sl.strike >= emHigh : sl.strike <= emLow } };
    }
  }

  // --- Writer dominance (windowed OI ratio - replaces raw buildup counts) ---
  const domRatio = windowPEOI / (windowCEOI || 1);
  const writerDominance =
    domRatio > 1.5  ? { label: 'PUT WRITERS LEADING',  strength: 'STRONG',   lean: 'BULLISH' } :
    domRatio > 1.2  ? { label: 'PUT WRITERS LEADING',  strength: 'MODERATE', lean: 'BULLISH' } :
    domRatio < 0.67 ? { label: 'CALL WRITERS LEADING', strength: 'STRONG',   lean: 'BEARISH' } :
    domRatio < 0.83 ? { label: 'CALL WRITERS LEADING', strength: 'MODERATE', lean: 'BEARISH' } :
                      { label: 'BALANCED POSITIONING', strength: 'EVEN',     lean: 'NEUTRAL' };

  // --- Market structure (walls from real OI maxima, not symmetric offsets) ---
  const ceWall = ceWritingZone.length ? ceWritingZone[0] : resistance.strike;
  const peWall = peWritingZone.length ? peWritingZone[0] : support.strike;
  const rangeWidth = ceWall - peWall;
  const rangePct = parseFloat((rangeWidth / spot * 100).toFixed(2));
  // Heuristic bands for NIFTY weeklies; revisit after more sessions
  const compression = rangePct < 2 ? 'COMPRESSED' : rangePct <= 4 ? 'NORMAL' : 'WIDE';
  const nearWall = Math.min(Math.abs(spot - peWall), Math.abs(ceWall - spot)) / spot * 100 < 0.4;
  const breakoutRisk = compression === 'COMPRESSED' ? (ivRegime === 'HIGH' ? 'ELEVATED' : 'MODERATE')
                     : nearWall ? 'MODERATE' : 'LOW';
  const premiumSelling = ivRegime === 'HIGH' ? 'FAVOURABLE' : ivRegime === 'NORMAL' ? 'NEUTRAL' : 'UNFAVOURABLE';

  // Research-only setup scanner. This is deliberately downstream-only data:
  // it is persisted for evidence analysis but is NOT passed into setup,
  // entry, risk, sizing, management, or orchestration.
  const setupScanner = scanSetups({
    setupFeatures: marketContext?.setupFeatures || null,
    trend5mPct: marketContext?.trend5mPct,
    trend15mPct: marketContext?.trend15mPct,
    trend30mPct: marketContext?.trend30mPct
  });

  // Unsigned gamma concentration research only. This deliberately does not
  // infer dealer positioning or a zero-gamma flip from open interest.
  const gammaConcentration = buildGammaConcentration(strikes, spot);

  // --- Phase 5/6 execution pipeline ---
  // Entry is evaluated only after real market-structure walls are known.
  const entryPlan = buildEntryPlan({
    strategy,
    spot,
    support: support.strike,
    resistance: resistance.strike,
    ceWall,
    peWall,
    expectedMove: { points: expectedMovePts, low: emLow, high: emHigh },
    tradeLegs,
    regime,
    features: marketFeatures,
    marketPhase: getMarketPhase(),
    dte,
    minutesRemaining: getMinutesRemainingIST(),
    chartIntelligence: marketContext?.chartIntelligence || null,
    setupFeatures: marketContext?.setupFeatures || null
  });

  const riskPlan = buildRiskPlan({
    strategy,
    tradeLegs,
    spot,
    support: support.strike,
    resistance: resistance.strike,
    peWall,
    ceWall,
    expectedMove: { points: expectedMovePts, low: emLow, high: emHigh },
    marketPhase: getMarketPhase(),
    dte,
    setupFeatures: marketContext?.setupFeatures || null,
    chartIntelligence: marketContext?.chartIntelligence || null,
    triggerInvalidation: entryPlan?.snapshot?.invalidationLevel ?? null
  });

  const managementPlan = buildManagementPlan({
    strategy,
    risk: riskPlan,
    entry: entryPlan,
    regime,
    spot
  });

  // --- Phase 7 position sizing ---
  // Initial owner-agreed ceilings; the private ledger supplies remaining capacity.
  const account = {
    capital: 10000,
    maxRiskPct: 10,
    dailyLossLimitRupees: 1000
  };
  const positionPlan = buildPositionPlan({
    strategy,
    tradeLegs,
    risk: riskPlan,
    account,
    marketPhase: getMarketPhase(),
    budget: ledger.snapshot()
  });

  const orchestration = buildDecisionOrchestration({
    strategy,
    setup,
    entry: entryPlan,
    risk: riskPlan,
    management: managementPlan,
    position: positionPlan,
    marketPhase: getMarketPhase(),
    regime
  });

  // Three concrete candidate expressions for research/UX. A is the exact
  // authoritative structure; B/C are counterfactual research candidates only.
  const researchCandidatePlans = buildResearchCandidatePlans({
    singleStrikeOnly: SINGLE_STRIKE_ONLY,
    strikes,
    regime,
    strategy,
    tradeLegs,
    orchestration,
    expiryDate,
    lotSize: NIFTY_LOT_SIZE,
    chartIntelligence: marketContext?.chartIntelligence || null
  });

  // Research-only signal journey. Tier A mirrors the existing authoritative
  // READY_TO_EXECUTE state; B/C never authorize execution.
  const signalTier = buildSignalTier({
    orchestration,
    setup,
    entry: entryPlan,
    risk: riskPlan,
    position: positionPlan,
    strategy,
    regime,
    marketPhase: getMarketPhase(),
    chartIntelligence: marketContext?.chartIntelligence || null
  });

  const readinessView = buildReadinessView({ setup, entry:entryPlan, regime, strategy,
    marketPhase:getMarketPhase(), chartAgreement:signalTier.chartAgreement, risk:riskPlan, position:positionPlan });
  const shadowTiming = (SHADOW_TIMING_V3 ? evaluateShadowTimingV3 : evaluateShadowTiming)({
    enabled:process.env.EDGE_SHADOW_TIMING_ENABLED === 'true',
    source:marketContext?.timingSource, candidates:researchCandidatePlans,
    input:{ spot, support:support.strike, resistance:resistance.strike, ceWall, peWall,
      regime, features:marketFeatures, marketPhase:getMarketPhase(), dte, minutesRemaining:getMinutesRemainingIST() } });

  // --- Single-leg trade plan (entry / stop-loss / target in premium points, delta approximation) ---
  if (tradeLegs && (strategy === 'LONG_CALL' || strategy === 'LONG_PUT') && tradeLegs.buyLeg) {
    const entryPrem = parseFloat(tradeLegs.buyLeg.premium);
    const legDelta = tradeLegs.legDelta || 0.5;
    let slPrem, tgtPrem, slBasis, targetBasis;
    if (riskPlan?.status === 'READY' && riskPlan.stop?.value > 0 && riskPlan.target1?.value > 0) {
      slPrem = riskPlan.stop.value;
      slBasis = riskPlan.stop.basis || ('Structure ' + Math.round(riskPlan.stop.underlying));
      tgtPrem = riskPlan.target1.value;
      targetBasis = riskPlan.target1.basis || ('Structure ' + Math.round(riskPlan.target1.underlying));
    } else if (strategy === 'LONG_CALL') {
      const inv = Number.isFinite(entryPlan?.snapshot?.invalidationLevel) && entryPlan.snapshot.invalidationLevel < spot
        ? entryPlan.snapshot.invalidationLevel : (support.strike < spot ? support.strike : peWall);
      slBasis = inv === entryPlan?.snapshot?.invalidationLevel ? 'Structure invalidation ' + Math.round(inv)
        : inv === support.strike ? 'Support ' + support.strike : 'PE wall ' + peWall;
      slPrem = entryPrem - legDelta * Math.max(0, spot - inv);
      const ups = [{ v: emHigh, l: 'EM high ' + emHigh }, { v: ceWall, l: 'CE wall ' + ceWall }]
        .filter(c => c.v > spot).sort((a, b) => a.v - b.v);
      const tgt = ups[0] || { v: emHigh, l: 'EM high ' + emHigh };
      targetBasis = tgt.l;
      tgtPrem = entryPrem + legDelta * Math.max(0, tgt.v - spot);
    } else {
      const inv = Number.isFinite(entryPlan?.snapshot?.invalidationLevel) && entryPlan.snapshot.invalidationLevel > spot
        ? entryPlan.snapshot.invalidationLevel : (resistance.strike > spot ? resistance.strike : ceWall);
      slBasis = inv === entryPlan?.snapshot?.invalidationLevel ? 'Structure invalidation ' + Math.round(inv)
        : inv === resistance.strike ? 'Resistance ' + resistance.strike : 'CE wall ' + ceWall;
      slPrem = entryPrem - legDelta * Math.max(0, inv - spot);
      const downs = [{ v: emLow, l: 'EM low ' + emLow }, { v: peWall, l: 'PE wall ' + peWall }]
        .filter(c => c.v < spot).sort((a, b) => b.v - a.v);
      const tgt = downs[0] || { v: emLow, l: 'EM low ' + emLow };
      targetBasis = tgt.l;
      tgtPrem = entryPrem + legDelta * Math.max(0, spot - tgt.v);
    }
    slPrem = Math.max(0.05, slPrem);
    const riskPts = entryPrem - slPrem;
    const rewardPts = tgtPrem - entryPrem;
    tradeLegs.single = true;
    tradeLegs.entry = entryPrem.toFixed(2);
    tradeLegs.stopLoss = slPrem.toFixed(2);
    tradeLegs.target = tgtPrem.toFixed(2);
    tradeLegs.slBasis = slBasis;
    tradeLegs.targetBasis = targetBasis;
    tradeLegs.riskRupees = pointsToRupees(riskPts);
    tradeLegs.rewardRupees = pointsToRupees(rewardPts);
    tradeLegs.planRRR = riskPts > 0 ? (rewardPts / riskPts).toFixed(2) : 'N/A';
  }

  // --- Factor breakdown (exposes the scoring engine's actual inputs) ---
  const factors = [
    { label: 'OI structure', value: Math.round(oiScore) },
    { label: 'PCR momentum', value: Math.round(pcrScore) },
    { label: 'Price vs max pain', value: Math.round(priceScore) }
  ];
  factors.push({ label: 'Volatility regime (' + ivRegime + ')', value: 0 });
  if (allAligned && activeSubs.length === 3) factors.push({ label: 'All signals aligned', value: 25 });
  else if (allAligned && activeSubs.length === 2) factors.push({ label: 'Signals aligned', value: 15 });

  // --- Signal quality grade: derived from the same vNext signal-quality score shown to the user ---
  const signalGrade = confidence >= 85 ? 'A+' : confidence >= 70 ? 'A' : confidence >= 55 ? 'B' : confidence >= 40 ? 'C' : confidence >= 25 ? 'D' : 'E';

  // --- Trade thesis (deterministic - assembled from the same inputs the engine scored) ---
  const strategyHuman = STRATEGY_NAMES[strategy] || strategy;
  const dirWord = bias.indexOf('BULL') >= 0 ? 'bullish' : bias.indexOf('BEAR') >= 0 ? 'bearish' : 'neutral';
  const thesisParts = [];
  thesisParts.push('Smart PCR at ' + pcr.toFixed(2) + ' with ' + writerDominance.label.toLowerCase() +
    (writerDominance.strength !== 'EVEN' ? ' (' + writerDominance.strength.toLowerCase() + ')' : '') + '.');
  thesisParts.push('PE wall at ' + peWall + ', CE wall at ' + ceWall +
    '; spot trading ' + (spot > maxPain ? 'above' : 'below') + ' max pain (' + maxPain + ').');
  if (strategy === 'WAIT') {
    thesisParts.push('No edge at current readings; ' + strategyHuman + ' until structure or volatility shifts.');
  } else if (ivRegime === 'HIGH') {
    thesisParts.push('Elevated near-ATM IV (' + nearAtmIV.toFixed(1) + ' pct) favours premium selling; ' + strategyHuman + ' offers defined-risk theta exposure consistent with the ' + dirWord + ' read.');
  } else if (ivRegime === 'LOW') {
    thesisParts.push('Low near-ATM IV (' + nearAtmIV.toFixed(1) + ' pct) favours long premium; ' + strategyHuman + ' aligns with the ' + dirWord + ' read.');
  } else {
    thesisParts.push('Near-ATM IV at ' + nearAtmIV.toFixed(1) + ' pct is mid-regime; ' + strategyHuman + ' fits the ' + dirWord + ' structure.');
  }
  const thesis = thesisParts.join(' ');

  // --- Counterarguments (the honest case against the current read) ---
  const counterarguments = [];
  const isBullBias = totalScore >= 10;
  const isBearBias = totalScore <= -10;
  if (isBullBias) {
    if (oiScore < 0) counterarguments.push('OI structure still leans bearish');
    if (priceScore < 0) counterarguments.push('Spot below max pain (' + maxPain + ')');
    if ((ceWall - spot) / spot < 0.008) counterarguments.push('CE wall at ' + ceWall + ' sits just overhead');
    if (ivState === 'CONTRADICTS') counterarguments.push('High IV undercuts the bullish read');
  } else if (isBearBias) {
    if (oiScore > 0) counterarguments.push('OI structure still leans bullish');
    if (priceScore > 0) counterarguments.push('Spot above max pain (' + maxPain + ')');
    if ((spot - peWall) / spot < 0.008) counterarguments.push('PE wall at ' + peWall + ' sits just below');
    if (ivState === 'CONTRADICTS') counterarguments.push('Low IV undercuts the bearish read');
  } else {
    counterarguments.push('A decisive break of either wall voids the range-bound thesis');
    if (breakoutRisk !== 'LOW') counterarguments.push('Breakout risk currently ' + breakoutRisk.toLowerCase());
  }
  if (confidence < 50) counterarguments.push('Conviction below 50 - modest signal strength');

  // --- Strategy invalidation conditions ---
  let invalidation = [];
  if (tradeLegs) {
    if (strategy === 'BEAR_CALL_SPREAD') invalidation = [
      'Spot closes above breakeven (' + tradeLegs.breakeven + ')',
      'PCR climbs above 1.2 (positioning turns bullish)',
      'IV regime drops to LOW (credit thesis void)'
    ];
    else if (strategy === 'BULL_PUT_SPREAD') invalidation = [
      'Spot closes below breakeven (' + tradeLegs.breakeven + ')',
      'PCR falls below 0.8 (positioning turns bearish)',
      'IV regime drops to LOW (credit thesis void)'
    ];
    else if (strategy === 'IRON_CONDOR') invalidation = [
      'Spot closes beyond ' + tradeLegs.breakevenLow + ' / ' + tradeLegs.breakevenHigh,
      'Either wall (PE ' + peWall + ' / CE ' + ceWall + ') breaks with OI unwinding',
      'IV regime drops to LOW (premium collection thesis void)'
    ];
    else if (strategy === 'LONG_CALL') invalidation = [
      'Spot closes below support (' + support.strike + ')',
      'Bias flips bearish on PCR breakdown',
      'IV spikes sharply (fresh entries overpay for premium)'
    ];
    else if (strategy === 'LONG_PUT') invalidation = [
      'Spot closes above resistance (' + resistance.strike + ')',
      'Bias flips bullish on PCR recovery',
      'IV spikes sharply (fresh entries overpay for premium)'
    ];
  }

  return {
    timestamp: new Date().toISOString(),
    spot,
    expiry: expiryDate,
    dte,
    pcr: parseFloat(pcr.toFixed(3)),
    totalCEOI,
    totalPEOI,
    avgIV: parseFloat(nearAtmIV.toFixed(2)),
    nearAtmIV: parseFloat(nearAtmIV.toFixed(2)),
    ivBasis: 'NEAR_ATM_MEDIAN_PM2',
    ivRegime,
    bias,
    biasLabel,
    confidence,
    signalQuality: confidence,
    atm: { strike: atm.strike, ceLTP: atm.ceLTP, peLTP: atm.peLTP,
      ceDelta: atm.ceDelta, peDelta: atm.peDelta, ceIV: atm.ceIV, peIV: atm.peIV,
      ceTheta: atm.ceTheta, peTheta: atm.peTheta },
    support: { strike: support.strike, peOI: support.peOI },
    resistance: { strike: resistance.strike, ceOI: resistance.ceOI },
    maxPain,
    useMaxPain,
    alphas: alphas.map(s => ({
      strike: s.strike,
      ceOI: s.ceOI, peOI: s.peOI,
      ceLTP: s.ceLTP, peLTP: s.peLTP,
      ceDelta: s.ceDelta, ceIV: s.ceIV,
      ceTheta: s.ceTheta, ceVega: s.ceVega
    })),
    decision: {
      strategy,
      candidates: strategyPick.candidates || [strategy],
      reason: strategyReason,
      tradeLegs,
      action: setup.action,
      setupQualified: setup.qualified,
      blockers: setup.blockers,
      entry: entryPlan,
      risk: riskPlan,
      management: managementPlan,
      position: positionPlan,
      orchestration,
      signalTier,
      ruleSpec: buildRuleSpec(),
      readinessView,
      shadowTiming,
      researchCandidatePlans,
      waitReason: orchestration.status === 'READY_TO_EXECUTE' ? null :
        (entryPlan?.reason || setup?.blockers?.join(', ') || orchestration?.blockers?.join(', ') || 'Waiting for qualification gates.'),
      regime: {
        direction: regime.direction,
        label: regime.label,
        score: regime.score,
        confidence: regime.confidence,
        signalQuality: regime.confidence,
        evidenceCoverage: regime.evidenceCoverage,
        missing: regime.missing,
        factors: regime.factors
      }
    },
    intel: { maxPain, ceWritingZone, peWritingZone, ceBuildup: ceBuildup.length, peBuildup: peBuildup.length,
      oiClusters: alphas.map(s => s.strike), optionFlow, gammaConcentration },
    warnings,
    explain: { factors, signalGrade, thesis, counterarguments, invalidation },
    expectedMove: { points: expectedMovePts, low: emLow, high: emHigh, strikeSafety },
    structure: { writerDominance, peWall, ceWall, rangeWidth, rangePct, compression, breakoutRisk, premiumSelling },
    volatility,
    market: {
      phase: getMarketPhase(),
      features: marketFeatures,
      regime,
      context: marketContext,
      setupScanner,
      chartIntelligence: marketContext?.chartIntelligence || null
    }
  };
}

// --- Polling loop ---
let pollTimer = null;
let backoffMs = 30000;
let expiryCache = { expiries: null, day: null, at: 0 };
let lastDbSizeSampleAt = 0;

async function getExpiriesCached() {
  const nowMs = Date.now();
  const istDay = new Date(nowMs + 19800000).toISOString().slice(0, 10);
  if (expiryCache.expiries && expiryCache.day === istDay && nowMs - expiryCache.at < 15 * 60000) {
    return expiryCache.expiries;
  }
  const expiries = await fetchUpstoxExpiries();
  if (expiries && expiries.length) {
    expiryCache = { expiries, day: istDay, at: nowMs };
  }
  return expiries;
}

async function poll() {
  try {
    freeTierQuota.recordHeartbeat();
    const phase = getMarketPhase();
    // Skip polling when closed ONLY if we already have data (startup fetch always runs once)
    if (phase === 'CLOSED' && lastResult !== null) {
      let shStatus = null;
      try {
        const sh = await shadowEvents.observe({now:Date.now(),marketPhase:phase});
        shStatus = sh?.status || null;
      } catch (_) { console.error('[shadow events] observation unavailable'); }
      backoffMs = shStatus === 'CLOSED_IDLE' ? 180000 : 60000;
      if (!shuttingDown) pollTimer = setTimeout(poll, backoffMs);
      return;
    }
    if (dataPool && Date.now() - lastDbSizeSampleAt > 6 * 3600000) {
      lastDbSizeSampleAt = Date.now();
      void queryDatabaseSize(dataPool).then(b => { if (b !== null) freeTierQuota.recordDbSize(b); });
    }
    const expiries = await getExpiriesCached();
    if (!expiries.length) throw new Error('No expiries returned');
    console.log('[upstox] expiries returned:', JSON.stringify(expiries.slice(0, 3)));
    const nearestExpiry = expiries[0];
    const chain = await fetchUpstoxChain(nearestExpiry);
    const chainObservedAt = Date.now();
    let marketContext = null;
    try {
      marketContext = await fetchMarketContext();
    } catch (contextErr) {
      console.error('[market context]', contextErr.message);
    }
    await ownerLimits.refresh();
    await ledger.refresh();
    const analysedEpoch = ledgerEpoch;
    const limitsToken = ownerLimits.token(); // the limits this analysis sizes under
    const result = analyse(chain, nearestExpiry, marketContext);
    if (result) {
      if (result.decision) result.decision.limitsToken = limitsToken;
      try {
        const tracking = await shadowEvents.observe({now:Date.now(),marketPhase:phase,
          source:marketContext?.timingSource,candidates:result.decision?.researchCandidatePlans,ruleSpec:result.decision?.ruleSpec,
          quotes:quotesFromChain(chain),quotesAt:chainObservedAt});
        result.decision.shadowEvents = {enabled:tracking.enabled,status:tracking.status,
          executionAllowed:false,eventIds:(tracking.events||[]).map(e=>e.id)};
      } catch (_) {
        console.error('[shadow events] observation unavailable');
        result.decision.shadowEvents = {enabled:true,status:'RECORDING_UNAVAILABLE',executionAllowed:false};
      }
      try {
        result.decision.optionExecutionIntelligence = await buildOptionExecutionIntelligence({
          candidatePlans: result.decision?.researchCandidatePlans || null,
          token: UPSTOX_TOKEN
        });
      } catch (optionChartErr) {
        console.error('[option execution intelligence]', optionChartErr.message);
        result.decision.optionExecutionIntelligence = {
          version:'OPTION_EXECUTION_INTELLIGENCE_V1',researchOnly:true,liveDecisionImpact:false,
          available:false,error:optionChartErr.message
        };
      }
      if (analysedEpoch !== ledgerEpoch) throw new Error('LEDGER_CHANGED_DURING_ANALYSIS');

      fetchErrorCount = 0;
      lastError = null;
      // Append slim snapshot to history for session grading
      history.push({
        ts: result.timestamp,
        spot: result.spot,
        bias: result.bias,
        biasLabel: result.biasLabel,
        confidence: result.confidence,
        pcr: result.pcr,
        ivRegime: result.ivRegime,
        avgIV: result.avgIV,
        strategy: result.decision?.strategy,
        signalGrade: result.explain?.signalGrade,
        tradeLegs: result.decision?.tradeLegs
      });
      if (history.length > HISTORY_LIMIT) history.shift();

      // Evidence snapshot: preserve the state that produced the decision.
      // Outcome is intentionally not guessed here; it is joined later to real future contract candles.
      const evidenceSnapshot = {
        id: String(result.timestamp) + '|' + String(result.decision?.strategy || 'WAIT') + '|' + String(result.decision?.orchestration?.status || 'UNKNOWN'),
        recordType: 'POLL_SNAPSHOT',
        timestamp: result.timestamp,
        spot: result.spot,
        expiry: result.expiry,
        dte: result.dte,
        strategy: result.decision?.strategy,
        tradeLegs: result.decision?.tradeLegs,
        regime: result.decision?.regime,
        volatility: result.volatility,
        signalQuality: result.signalQuality,
        entryStatus: result.decision?.entry?.status,
        entry: result.decision?.entry,
        risk: result.decision?.risk,
        position: result.decision?.position,
        orchestrationStatus: result.decision?.orchestration?.status,
        orchestration: result.decision?.orchestration,
        features: result.market?.features,
        setupFeatures: result.market?.context?.setupFeatures || null,
        setupScanner: result.market?.setupScanner || null,
        chartIntelligence: result.market?.chartIntelligence || null,
        signalTier: result.decision?.signalTier || null,
        ruleSpec: result.decision?.ruleSpec || null,
        readinessView: result.decision?.readinessView || null,
        shadowTiming: result.decision?.shadowTiming || null,
        researchCandidatePlans: result.decision?.researchCandidatePlans || null,
        optionExecutionIntelligence: result.decision?.optionExecutionIntelligence || null,
        gammaConcentration: result.intel?.gammaConcentration || null,
        optionFlow: result.intel?.optionFlow,
        pcr: result.pcr,
        maxPain: result.maxPain,
        support: result.support,
        resistance: result.resistance
      };
      evidenceSnapshot.evidenceKey = evidenceKey(evidenceSnapshot);
      evidenceSnapshot.setupFeatureTags = setupFeatureTags(evidenceSnapshot);
      evidenceSnapshot.setupEvidenceKey = setupEvidenceKey(evidenceSnapshot);
      if (result?.market?.phase === 'OPEN') {
        // Opt-in: persist only changes in research state; never erase the full historical archive.
        // Signal generation above this block, READY decisions and notifications remain untouched.
        const observed = LIGHTWEIGHT_EVIDENCE ? {
          id:evidenceSnapshot.id,recordType:'POLL_SNAPSHOT',timestamp:evidenceSnapshot.timestamp,
          spot:evidenceSnapshot.spot,expiry:evidenceSnapshot.expiry,strategy:evidenceSnapshot.strategy,
          tradeLegs:evidenceSnapshot.tradeLegs,regime:evidenceSnapshot.regime,
          orchestration:evidenceSnapshot.orchestration,orchestrationStatus:evidenceSnapshot.orchestrationStatus,
          entry:evidenceSnapshot.entry,entryStatus:evidenceSnapshot.entryStatus,
          risk:evidenceSnapshot.risk,signalTier:evidenceSnapshot.signalTier,ruleSpec:evidenceSnapshot.ruleSpec,
          readinessView:evidenceSnapshot.readinessView,shadowTiming:evidenceSnapshot.shadowTiming,
          chartIntelligence:evidenceSnapshot.chartIntelligence && {
            verdict:evidenceSnapshot.chartIntelligence.verdict,
            previousDay:evidenceSnapshot.chartIntelligence.previousDay,
            structure:evidenceSnapshot.chartIntelligence.structure
          },
          researchCandidatePlans:evidenceSnapshot.researchCandidatePlans && {
            version:evidenceSnapshot.researchCandidatePlans.version,
            plans:Object.fromEntries(Object.entries(evidenceSnapshot.researchCandidatePlans.plans||{}).map(
              ([tier,plan])=>[tier,{strategy:plan.strategy,available:plan.available,legs:plan.legs}]))
          }
        } : evidenceSnapshot;
        await decisionRecorder.record(evidenceSnapshot, observed);
      }
      if (analysedEpoch !== ledgerEpoch) throw new Error('LEDGER_CHANGED_DURING_PERSISTENCE');
      // A READY computed under limits that changed, failed or expired meanwhile is never published.
      if (!ownerLimits.servable(result)) throw new Error('OWNER_LIMITS_CHANGED_DURING_ANALYSIS');
      lastResult = result;
      // Optional census observes every successful OPEN poll, independent of execution gates.
      // Recording failures are isolated from the live dashboard and never promote a signal.
      void opportunityResearch.observe(result,{lotSize:NIFTY_LOT_SIZE,budget:ledger.snapshot(),observedAt:Date.now()});
      // Independent, opt-in research. Fetches 1m index candles AFTER the decision is committed;
      // never blocks signal/strike selection, publishing, ledger or paper execution.
      const timingPromise = opportunityResearch.observeTiming(result,{marketContext,lotSize:NIFTY_LOT_SIZE,observedAt:Date.now()});
      if (result?.market?.phase === 'OPEN') {
        void timingPromise.then(() => sandboxExecution.tick()).catch(() => {});
        if (result.decision?.orchestration?.status === 'READY_TO_EXECUTE') void sandboxExecution.tick().catch(() => {});
      }
      lastFetchTime = Date.now();
      // Presentation-only alert producer. Never affects signal generation, evidence or trade gates.
      edgeWebPush.onSuccessfulPoll(result);
      // Optional send-only transport. Its durable queue/errors never gate the live decision.
      void edgeTelegram.onSuccessfulPoll(result);
    }
    backoffMs = 30000;
  } catch (err) {
    lastResult = null;
    fetchErrorCount++;
    lastError = { message: err.message, time: new Date().toISOString() };
    backoffMs = Math.min(backoffMs * 2, 300000);
    console.error('[poll error]', err.message, '- next in', backoffMs / 1000, 's');
  }
  if (!shuttingDown) pollTimer = setTimeout(poll, backoffMs);
}

// --- HTTP routes ---
app.get('/', (req, res) => {
  res.json({ status: 'EDGE online',
    phase: getMarketPhase(), lastFetch: lastFetchTime,
    errors: fetchErrorCount, tokenExpired, lastError });
});

app.get('/healthz', (req, res) => {
  const ok = !shuttingDown;
  res.status(ok ? 200 : 503).json({
    ok,
    service: 'edge-backend',
    status: shuttingDown ? 'shutting_down' : 'alive',
    uptimeSec: Math.round(process.uptime()),
    phase: getMarketPhase(),
    shuttingDown,
    serverTime: new Date().toISOString()
  });
});

app.get('/readyz', async (req, res) => {
  const db = dataPool ? await pingDatabase(dataPool) : { configured: false, ok: false };
  if (db.configured) {
    if (db.ok) freeTierQuota.recordDbQuery({ readBytes: 64 });
    else freeTierQuota.recordDbError({ code: db.errorCode });
  }
  const qt = freeTierQuota.status();
  const ready = !shuttingDown && evidenceInitialized && (!dataPool || db.ok === true);
  res.status(ready ? 200 : 503).json({
    ok: ready,
    ready,
    phase: getMarketPhase(),
    marketOpen: isTradingDay(Date.now()) && getMarketPhase() === 'OPEN',
    evidenceInitialized,
    postgres: db,
    freeTier: {
      mode: qt.mode,
      conserving: qt.conserving,
      neonCuHoursPct: qt.neon.cuHoursPct,
      neonEgressPct: qt.neon.egressPct,
      neonStorageMb: qt.neon.databaseSizeMb,
      likelySuspended: qt.neon.likelySuspended
    },
    upstoxConfigured: Boolean(UPSTOX_TOKEN),
    tokenExpired,
    lastFetch: lastFetchTime,
    liveDataFresh: isLiveDataFresh(lastFetchTime),
    fetchErrorCount,
    uptimeSec: Math.round(process.uptime()),
    serverTime: new Date().toISOString()
  });
});

app.get('/api/v1/system/quota', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  freeTierQuota.recordHeartbeat();
  res.json({ status: 'ok', freeTier: freeTierQuota.status() });
});

const dataHandler = (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const phase = getMarketPhase();
  const availability = dashboardAvailability(phase, lastResult, lastFetchTime);
  if (!availability.ok) return res.status(503).json({
    error: availability.reason,
    phase,
    lastFetch: lastFetchTime,
    tokenExpired,
    lastError
  });
  if (lastResult?.decision?.orchestration?.status === 'READY_TO_EXECUTE' && !ledger.snapshot().confirmed) return res.status(503).json({error:'TRADE_LOG_RECHECK_REQUIRED',phase});
  // A cached READY is served only while the exact limits it was sized under are still current and fresh.
  if (!ownerLimits.servable(lastResult)) return res.status(503).json({error:'OWNER_LIMITS_RECHECK_REQUIRED',phase});
  res.json(lastResult);
};
app.get('/data', dataHandler);
app.get('/analysis', dataHandler);
// Isolated observational overlay: never adds permission to /data or execution gates.
app.get('/api/v1/trade-plans', (req,res)=>{
  res.setHeader('Cache-Control','no-store');
  if(process.env.EDGE_TRADE_PLANNER_ENABLED!=='true')return res.status(404).json({error:'TRADE_PLANNER_DISABLED'});
  const available=dashboardAvailability(getMarketPhase(),lastResult,lastFetchTime);
  if(!available.ok)return res.status(503).json({error:available.reason,mode:'SHADOW'});
  if (!ownerLimits.servable(lastResult)) return res.status(503).json({error:'OWNER_LIMITS_RECHECK_REQUIRED'});
  res.json(buildTradePlans(lastResult));
});
app.get('/api/v1/dashboard', dataHandler);
app.get('/api/v1/market/status', (req, res) => {
  const nextOpen = getNextOpenIST();
  res.json({
    phase: getMarketPhase(),
    tokenExpired,
    serverTime: new Date().toISOString(),
    lastFetch: lastFetchTime,
    liveDataFresh: isLiveDataFresh(lastFetchTime),
    minutesRemaining: getMinutesRemainingIST(),
    nextOpen: nextOpen ? nextOpen.toISOString() : null,
    keepAlive: keepAlive.status()
  });
});

// Read-only factual shadow report; no owner trade data or mutation endpoint.
app.get('/api/v1/shadow-events', async (req,res) => {
  try { res.json(await shadowEvents.recent()); }
  catch (_) { res.status(503).json({error:'SHADOW_EVENTS_UNAVAILABLE'}); }
});

// Query: ?limit=N (default 100, max HISTORY_LIMIT), ?since=ISO (filter by timestamp)
app.get('/evidence/snapshots', (req,res) => {
  const limit=Math.min(EVIDENCE_LIMIT,parseInt(req.query.limit,10)||100);
  res.json({count:Math.min(limit,evidenceSnapshots.length),total:evidenceSnapshots.length,storage:evidenceStore.status(),entries:evidenceSnapshots.slice(-limit)});
});

app.get('/evidence/signal-funnel', (req,res) => {
  res.json({ ...buildSignalFunnel(evidenceSnapshots), collectionMode:LIGHTWEIGHT_EVIDENCE?'LIGHTWEIGHT':'FULL',
    samplingCaveat:LIGHTWEIGHT_EVIDENCE?'Observation counts represent changed states, not every poll. Historical full and lightweight records may be mixed.':null });
});

app.get('/evidence/price-action', (req,res) => {
  res.json(buildPriceActionResearch(evidenceSnapshots));
});

app.get('/evidence/intelligence', (req,res) => {
  const clamp=(v,lo,hi,fallback)=>{
    const x=Number(v);
    return Number.isFinite(x)?Math.max(lo,Math.min(hi,x)):fallback;
  };
  const requested=parseInt(req.query.minSamples,10);
  const minSamples=Number.isFinite(requested)?Math.max(1,Math.min(1000,requested)):20;
  const minTrainSamples=clamp(req.query.minTrainSamples,1,1000,clamp(process.env.EDGE_EVIDENCE_MIN_TRAIN,1,1000,20));
  const minTestSamples=clamp(req.query.minTestSamples,1,1000,clamp(process.env.EDGE_EVIDENCE_MIN_TEST,1,1000,10));
  const testFraction=clamp(req.query.testFraction,0.1,0.5,clamp(process.env.EDGE_EVIDENCE_TEST_FRACTION,0.1,0.5,0.30));
  const frictionProfile=String(req.query.frictionProfile||process.env.EDGE_RESEARCH_FRICTION_PROFILE||'UPSTOX_STANDARD_NSE_OPTIONS_2026');
  const roundTripBpsOnGrossPremium=clamp(req.query.frictionBps,0,500,clamp(process.env.EDGE_RESEARCH_FRICTION_BPS,0,500,0));
  const flatRupeesPerLegRoundTrip=clamp(req.query.flatCostPerLeg,0,1000,clamp(process.env.EDGE_RESEARCH_FLAT_COST_PER_LEG,0,1000,0));
  const slippageBps=clamp(req.query.slippageBps,0,500,clamp(process.env.EDGE_RESEARCH_SLIPPAGE_BPS,0,500,0));
  const walkForwardMinTrainSamples=clamp(req.query.wfMinTrain,1,1000,clamp(process.env.EDGE_WF_MIN_TRAIN,1,1000,20));
  const walkForwardMinTestSamples=clamp(req.query.wfMinTest,1,1000,clamp(process.env.EDGE_WF_MIN_TEST,1,1000,5));
  const walkForwardTestWindowSize=clamp(req.query.wfTestWindow,1,1000,clamp(process.env.EDGE_WF_TEST_WINDOW,1,1000,10));
  const walkForwardStepSize=clamp(req.query.wfStep,1,1000,clamp(process.env.EDGE_WF_STEP,1,1000,10));
  const walkForwardMaxFolds=clamp(req.query.wfMaxFolds,1,50,clamp(process.env.EDGE_WF_MAX_FOLDS,1,50,12));
  res.json(buildEvidenceIntelligence(evidenceSnapshots,{
    minSamples,minTrainSamples,minTestSamples,testFraction,
    walkForwardMinTrainSamples,walkForwardMinTestSamples,walkForwardTestWindowSize,walkForwardStepSize,walkForwardMaxFolds,
    friction:{profileName:frictionProfile,roundTripBpsOnGrossPremium,flatRupeesPerLegRoundTrip,slippageBps,lotSize:NIFTY_LOT_SIZE}
  }));
});

app.get('/evidence/status', (req,res) => {
  const counts = evidenceSnapshots.reduce((a,r)=>{a[r.recordType||'UNKNOWN']=(a[r.recordType||'UNKNOWN']||0)+1;return a;},{});
  res.json({ total:evidenceSnapshots.length, counts, storage:evidenceStore.status(), archive:dataPool?{configured:false,provider:'POSTGRES_PRIMARY'}:evidenceArchive.status(), collectionMode:LIGHTWEIGHT_EVIDENCE?'LIGHTWEIGHT':'FULL', harvester:outcomeHarvester.getStatus(), researchCandidateHarvester:researchCandidateHarvester.getStatus(), lastDecisionFingerprint: decisionRecorder.lastFingerprint() });
});

registerEvidenceMonitoring(app, {
  store:evidenceStore, archive:evidenceArchive, postgresPrimary:!!dataPool,
  getSnapshots:()=>evidenceSnapshots,
  getLastPollAt:()=>lastFetchTime ? new Date(lastFetchTime).toISOString() : null,
  isInitialized:()=>evidenceInitialized,
  harvester:outcomeHarvester, researchHarvester:researchCandidateHarvester,
  collectionMode:LIGHTWEIGHT_EVIDENCE?'LIGHTWEIGHT':'FULL'
});

app.post('/evidence/archive/verify', async (req,res) => {
  if(dataPool)return res.status(409).json({error:'POSTGRES_IS_PRIMARY_STORE'});
  const result = await evidenceArchive.verify(evidenceSnapshots.slice());
  res.status(result.ok ? 200 : 503).json({ ...result, archive:dataPool?{configured:false,provider:'POSTGRES_PRIMARY'}:evidenceArchive.status() });
});

app.post('/evidence/harvest', async (req,res) => {
  const status = await outcomeHarvester.run();
  const research = await researchCandidateHarvester.run();
  res.json({authoritative:status,researchCandidates:research});
});

app.get('/history', (req, res) => {
  const limit = Math.min(HISTORY_LIMIT, parseInt(req.query.limit, 10) || 100);
  const since = req.query.since ? new Date(req.query.since).getTime() : 0;
  let slice = history;
  if (since) slice = slice.filter(h => new Date(h.ts).getTime() >= since);
  res.json({ count: slice.length, total: history.length, entries: slice.slice(-limit) });
});

const server = http.createServer(app);

async function restoreEvidenceArchive() {
  if (dataPool) {
    // Avoid decompressing the same archive twice at startup.
    // Import existing local observations without duplicating already persisted IDs.
    await ensureRuntimeIndexes(dataPool);
    for(const row of localEvidenceStore.load()) {
      if(!await withDbRetry(() => evidenceStore.append(row))) throw new Error('EVIDENCE_MIGRATION_FAILED');
    }
    const merged=await withDbRetry(() => evidenceStore.load());
    evidenceSnapshots.splice(0,evidenceSnapshots.length,...merged);
    const dbBytes = await queryDatabaseSize(dataPool);
    if (dbBytes !== null) freeTierQuota.recordDbSize(dbBytes);
    console.log('[evidence postgres] restored',merged.length,'records');
    return;
  }
  const restored = await evidenceArchive.restore();
  if (restored.restored) {
    const merged = new Map();
    for (const record of restored.records.concat(evidenceSnapshots)) {
      const key = record.id ? String(record.recordType || '') + '|' + String(record.id) : JSON.stringify(record);
      merged.set(key, record);
    }
    const rows = Array.from(merged.values()).sort((a,b) => String(a.timestamp || '').localeCompare(String(b.timestamp || '')));
    evidenceSnapshots.splice(0, evidenceSnapshots.length, ...rows.slice(-EVIDENCE_LIMIT));
    console.log('[evidence archive] restored', restored.records.length, 'records; merged total', evidenceSnapshots.length);
  } else if (restored.reason === 'ERROR') {
    console.error('[evidence archive] restore failed:', restored.error);
  }
  // Seed an empty/new archive from any local evidence we still have.
  if (evidenceArchive.status().configured && evidenceSnapshots.length && !restored.restored) {
    const seeded = await evidenceArchive.backup(evidenceSnapshots);
    if (!seeded.backedUp) console.error('[evidence archive] initial backup failed:', seeded.error || seeded.reason);
  }
  if (evidenceArchive.status().configured && evidenceSnapshots.length) {
    const verification = await evidenceArchive.verify(evidenceSnapshots.slice());
    console.log('[evidence archive] startup round-trip verification', JSON.stringify(verification));
  }
  evidenceArchive.start(() => evidenceSnapshots.slice());
  console.log('[evidence archive] status', JSON.stringify(evidenceArchive.status()));
}

let shuttingDown = false;
async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  edgeTelegram.stop();
  sandboxExecution.stop();
  keepAlive.stop();
  opportunityResearch.stop();
  console.log('[shutdown]', signal, '- checkpointing and draining connections');
  try { if (!dataPool) await evidenceArchive.backup(evidenceSnapshots); } catch (err) { console.error('[evidence archive] shutdown backup failed:', err.message); }
  const closePool = async () => {
    try { if (dataPool && typeof dataPool.end === 'function') await dataPool.end(); }
    catch (_) {}
  };
  server.close(async () => { await closePool(); process.exit(0); });
  setTimeout(async () => { await closePool(); process.exit(0); }, 10000).unref();
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

server.listen(PORT, async () => {
  console.log('EDGE backend on port', PORT);
  const probeUrl = new URL('https://api.upstox.com/v2/option/contract');
  probeUrl.searchParams.set('instrument_key', 'NSE_INDEX|Nifty 50');
  console.log('[upstox] expiry URL constructed:', probeUrl.toString());
  try { await restoreEvidenceArchive(); }
  catch (err) {
    // Log only a safe diagnostic (error name + code, or a fixed-vocabulary message); never the
    // connection string, host or payload contents.
    const code = /^[A-Za-z0-9_]{1,40}$/.test(String(err && err.code || '')) ? err.code : 'NONE';
    const name = /^[A-Za-z0-9_]{1,40}$/.test(String(err && err.name || '')) ? err.name : 'Error';
    const known = /^[A-Z_0-9]+$/.test(String(err && err.message || '')) ? err.message : null;
    console.error('[evidence] durable restore failed; startup will retry', JSON.stringify({ name, code, ...(known ? { message: known } : {}) }));
    setTimeout(()=>process.exit(1),1000);
    return;
  }
  evidenceInitialized = true;
  outcomeHarvester.start();
  edgeTelegram.start();
  sandboxExecution.start();
  keepAlive.start();
  researchCandidateHarvester.start();
  opportunityResearch.start();
  const researchStartup=opportunityResearch.status(),sandboxStartup=sandboxExecution.status();
  console.info('[edge startup configuration]',JSON.stringify({
    opportunityReports:researchStartup.enabled===true,
    triggeredExitV2:researchStartup.triggeredExitV2?.enabled===true,
    timingLab:researchStartup.timingLab?.enabled===true,
    impulseReaper:researchStartup.timingLab?.independentEnabled===true,
    sandboxEnabled:sandboxStartup.enabled===true,
    sandboxConfigured:sandboxStartup.configured===true,
    monthlyGuardian:sandboxStartup.monthlyGuardianEnabled===true,
    autopilot:sandboxStartup.autopilotConfigured===true,
    autopilotExitPolicy:sandboxStartup.autopilotExitPolicy,
    broker:sandboxStartup.broker,
    liveOrdersSupported:false
  }));
  poll();
});
