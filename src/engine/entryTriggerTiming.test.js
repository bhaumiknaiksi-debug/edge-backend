'use strict';
const assert = require('node:assert/strict');
const { buildEntryPlan } = require('./entryEngine');
const { buildRiskPlan } = require('./riskEngine');
const { buildManagementPlan } = require('./managementEngine');
const { buildPositionPlan } = require('./positionSizingEngine');
const { buildDecisionOrchestration } = require('./decisionOrchestrator');
const { buildSignalTier } = require('./signalTier');
const { buildResearchCandidatePlans } = require('./candidatePlanEngine');
const { budget } = require('../trading/ledger');

const NOW = new Date();
const TODAY = budget({ trades: [] }, NOW).day;
const ownerBudget = {
  ...budget({ trades: [], confirmedDay: TODAY }, NOW, {
    capital: 10000, daily: 1000, perTrade: 1000, costReserve: 100, source: 'SANDBOX_POLICY'
  }),
  checkedAt: NOW.toISOString()
};

const baseTradeLegs = {
  buyLeg: { instrumentKey: 'NSE_FO|25350CE', contractId: 'NIFTY 29 DEC 25350 CE', strike: 25350, type: 'CE', premium: 70.15, bid: 69.85, ask: 70.15, delta: 0.5 },
  legDelta: 0.5,
  lotSize: 25
};

// 1. Legacy fallback parity (no intraday structure passed -> preserves static support/resistance gate)
{
  const legacyBlocked = buildEntryPlan({
    strategy: 'LONG_CALL', spot: 25390, support: 25250, resistance: 25550,
    ceWall: 25600, peWall: 25000, expectedMove: { low: 25200, high: 25580 },
    tradeLegs: baseTradeLegs, regime: { direction: 'BULLISH' },
    features: { trend30mPct: 0.4, sessionChangePct: 0.5, optionFlow: { aggregate: { label: 'BULLISH_FLOW' } } },
    marketPhase: 'OPEN', dte: 1
  });
  assert.equal(legacyBlocked.triggerReady, false);
  assert.equal(legacyBlocked.evidence.triggerBasis, 'CHAIN_RESISTANCE_FALLBACK');

  const legacyRisk = buildRiskPlan({
    strategy: 'LONG_CALL', tradeLegs: baseTradeLegs, spot: 25390,
    support: 25250, resistance: 25550, peWall: 25000, ceWall: 25600,
    expectedMove: { low: 25200, high: 25580 }, marketPhase: 'OPEN', dte: 1
  });
  // Static ATM-3 (25250) sits 140 pts below 25390 -> option stop collapses to 0.15 (or 0.05 at 150+ pts)!
  assert.equal(legacyRisk.stop.value, 0.15);
  const clampedRisk = buildRiskPlan({
    strategy: 'LONG_CALL', tradeLegs: baseTradeLegs, spot: 25390,
    support: 25240, resistance: 25550, peWall: 25000, ceWall: 25600,
    expectedMove: { low: 25200, high: 25580 }, marketPhase: 'OPEN', dte: 1
  });
  assert.equal(clampedRisk.stop.value, 0.05);
}

// 2. Baseline-vs-New: ORB Breakout resolves ATM+3 starvation & unrealistic 0.05 stop clamp
{
  const setupFeatures = {
    openingRange: { available: true, high: 25365, low: 25310, width: 55, position: 'ABOVE' },
    vwap: { available: true, value: 25360, distancePct: 0.12, slope: 0.04 },
    atr: { value: 20 }
  };
  const chartIntelligence = {
    verdict: 'BULLISH',
    technicals: { atr: 20 },
    structure: { fiveMinute: { lastSwingHigh: 25380, lastSwingLow: 25350 }, fifteenMinute: { lastSwingHigh: 25370, lastSwingLow: 25335 } },
    previousDay: { high: 25420, low: 25240, close: 25300 },
    cpr: { daily: { pivot: 25320, bc: 25290, tc: 25345 } },
    levelEvents: []
  };
  const features = { trend5mPct: 0.12, trend15mPct: 0.25, trend30mPct: 0.4, sessionChangePct: 0.55, optionFlow: { aggregate: { label: 'BULLISH_FLOW' } } };

  const entry = buildEntryPlan({
    strategy: 'LONG_CALL', spot: 25390, support: 25250, resistance: 25550,
    ceWall: 25600, peWall: 25000, expectedMove: { low: 25200, high: 25580 },
    tradeLegs: baseTradeLegs, regime: { direction: 'BULLISH' },
    features, marketPhase: 'OPEN', dte: 1, setupFeatures, chartIntelligence
  });
  assert.equal(entry.status, 'READY_TO_ENTER');
  assert.equal(entry.triggerReady, true);
  assert.equal(entry.evidence.triggerBasis, 'ORB_BREAKOUT');
  assert.ok(entry.snapshot.invalidationLevel >= 25335 && entry.snapshot.invalidationLevel <= 25365);

  const risk = buildRiskPlan({
    strategy: 'LONG_CALL', tradeLegs: baseTradeLegs, spot: 25390,
    support: 25250, resistance: 25550, peWall: 25000, ceWall: 25600,
    expectedMove: { low: 25200, high: 25580 }, marketPhase: 'OPEN', dte: 1,
    setupFeatures, chartIntelligence, triggerInvalidation: entry.snapshot.invalidationLevel
  });
  assert.equal(risk.status, 'READY');
  assert.ok(risk.stop.value >= 50 && risk.stop.value < 70, 'structural stop must avoid 0.05 PE-wall collapse');
  assert.ok(risk.stop.basis && !risk.stop.basis.includes('25000'));

  const setup = { qualified: true, blockers: [] };
  const management = buildManagementPlan({ strategy: 'LONG_CALL', risk, entry, regime: { direction: 'BULLISH' }, spot: 25390 });
  const position = buildPositionPlan({ strategy: 'LONG_CALL', tradeLegs: baseTradeLegs, risk, marketPhase: 'OPEN', budget: ownerBudget });
  assert.equal(position.status, 'READY');
  const orchestration = buildDecisionOrchestration({
    strategy: 'LONG_CALL', setup, entry, risk, management, position,
    marketPhase: 'OPEN', regime: { direction: 'BULLISH' }
  });
  assert.equal(orchestration.status, 'READY_TO_EXECUTE');
  assert.equal(orchestration.executionAllowed, true);
  const tier = buildSignalTier({
    orchestration, setup, entry, risk, position, strategy: 'LONG_CALL',
    regime: { direction: 'BULLISH' }, marketPhase: 'OPEN', chartIntelligence
  });
  assert.equal(tier.tier, 'A');
  assert.equal(tier.executionAllowed, true);
}

// 3. VWAP Pullback Continuation triggers inside wide opening range without needing ATM+3
{
  const vwapEntry = buildEntryPlan({
    strategy: 'LONG_CALL', spot: 25380, support: 25250, resistance: 25550,
    ceWall: 25600, peWall: 25000, expectedMove: { low: 25200, high: 25580 },
    tradeLegs: baseTradeLegs, regime: { direction: 'BULLISH' },
    features: { trend5mPct: 0.10, trend15mPct: 0.18, trend30mPct: 0.25, sessionChangePct: 0.30, optionFlow: { aggregate: { label: 'BULLISH_FLOW' } } },
    marketPhase: 'OPEN', dte: 1,
    setupFeatures: { openingRange: { available: true, high: 25430, low: 25280, width: 150, position: 'INSIDE' }, vwap: { available: true, value: 25345, distancePct: 0.14, slope: 0.03 }, atr: { value: 22 } },
    chartIntelligence: { verdict: 'BULLISH', structure: { fiveMinute: {}, fifteenMinute: {} }, levelEvents: [] }
  });
  assert.equal(vwapEntry.triggerReady, true);
  assert.equal(vwapEntry.evidence.triggerBasis, 'VWAP_PULLBACK');
}

// 4. Exhausted spike protection refuses overextended chase entries
{
  const exhausted = buildEntryPlan({
    strategy: 'LONG_CALL', spot: 25520, support: 25350, resistance: 25650,
    ceWall: 25700, peWall: 25200, expectedMove: { low: 25300, high: 25700 },
    tradeLegs: baseTradeLegs, regime: { direction: 'STRONG_BULLISH' },
    features: { trend5mPct: 0.30, trend15mPct: 0.60, trend30mPct: 0.90, sessionChangePct: 1.1 },
    marketPhase: 'OPEN', dte: 1,
    setupFeatures: { openingRange: { available: true, high: 25365, low: 25310, width: 55, position: 'ABOVE' }, vwap: { available: true, value: 25330, distancePct: 0.75, slope: 0.08 }, atr: { value: 20 } },
    chartIntelligence: { verdict: 'BULLISH', structure: { fifteenMinute: { lastSwingHigh: 25390 } }, levelEvents: [] }
  });
  assert.equal(exhausted.triggerReady, false);
  assert.equal(exhausted.evidence.exhausted, true);
}

// 5. Liquidity sweep & counter-trend protection blocks false breakouts
{
  const swept = buildEntryPlan({
    strategy: 'LONG_CALL', spot: 25385, support: 25250, resistance: 25550,
    ceWall: 25600, peWall: 25000, expectedMove: { low: 25200, high: 25580 },
    tradeLegs: baseTradeLegs, regime: { direction: 'BULLISH' },
    features: { trend5mPct: -0.22, trend15mPct: 0.10, trend30mPct: 0.20 },
    marketPhase: 'OPEN', dte: 1,
    setupFeatures: { openingRange: { available: true, high: 25365, low: 25310, width: 55, position: 'ABOVE' }, vwap: { available: true, value: 25360, distancePct: 0.10, slope: 0.02 }, atr: { value: 20 } },
    chartIntelligence: { verdict: 'NEUTRAL', structure: {}, levelEvents: [{ type: 'LIQUIDITY_SWEEP_HIGH', value: 25380 }] }
  });
  assert.equal(swept.triggerReady, false);
  assert.equal(swept.evidence.falseBreakGuarded, true);
}

// 6. Symmetrical Bearish Breakdown (LONG_PUT) & Strike Selection Invariance Check
{
  const putLegs = {
    buyLeg: { instrumentKey: 'NSE_FO|25350PE', contractId: 'NIFTY 29 DEC 25350 PE', strike: 25350, type: 'PE', premium: 75, bid: 74.5, ask: 75, delta: -0.5 },
    legDelta: -0.5,
    lotSize: 25
  };
  const putSetup = { openingRange: { available: true, high: 25370, low: 25310, width: 60, position: 'BELOW' }, vwap: { available: true, value: 25335, distancePct: -0.18, slope: -0.05 }, atr: { value: 22 } };
  const putChart = { verdict: 'BEARISH', structure: { fiveMinute: { lastSwingHigh: 25325, lastSwingLow: 25295 }, fifteenMinute: { lastSwingHigh: 25350, lastSwingLow: 25305 } }, levelEvents: [] };
  const putEntry = buildEntryPlan({
    strategy: 'LONG_PUT', spot: 25290, support: 25150, resistance: 25450,
    ceWall: 25600, peWall: 25000, expectedMove: { low: 25100, high: 25480 },
    tradeLegs: putLegs, regime: { direction: 'BEARISH' },
    features: { trend5mPct: -0.14, trend15mPct: -0.25, trend30mPct: -0.35, sessionChangePct: -0.45 },
    marketPhase: 'OPEN', dte: 1, setupFeatures: putSetup, chartIntelligence: putChart
  });
  assert.equal(putEntry.triggerReady, true);
  const putRisk = buildRiskPlan({
    strategy: 'LONG_PUT', tradeLegs: putLegs, spot: 25290,
    support: 25150, resistance: 25450, peWall: 25000, ceWall: 25600,
    expectedMove: { low: 25100, high: 25480 }, marketPhase: 'OPEN', dte: 1,
    setupFeatures: putSetup, chartIntelligence: putChart, triggerInvalidation: putEntry.snapshot.invalidationLevel
  });
  assert.equal(putRisk.status, 'READY');
  assert.ok(putRisk.stop.value >= 50 && putRisk.stop.underlying <= 25370);

  // Strike selection invariance check: buildResearchCandidatePlans contracts unchanged
  const strikes = [25250, 25300, 25350, 25400, 25450].map((k, i) => ({
    strike: k,
    ceLTP: 140 - i * 25, ceBid: 139 - i * 25, ceAsk: 140 - i * 25, ceDelta: 0.65 - i * 0.08, ceInstrumentKey: 'NSE_FO|' + k + 'CE',
    peLTP: 50 + i * 25, peBid: 49 + i * 25, peAsk: 50 + i * 25, peDelta: -(0.35 + i * 0.08), peInstrumentKey: 'NSE_FO|' + k + 'PE'
  }));
  const plans = buildResearchCandidatePlans({
    singleStrikeOnly: true, strikes, regime: { direction: 'BEARISH' }, strategy: 'LONG_PUT',
    tradeLegs: putLegs, orchestration: { status: 'NO_TRADE' }, expiryDate: '2026-12-29', lotSize: 25
  }).plans;
  assert.equal(plans.A.legs.buyLeg.instrumentKey, 'NSE_FO|25350PE');
  assert.equal(plans.B.available, false);
}

console.log('Entry trigger & structural risk geometry PASS: baseline ATM±3 deadlock resolved, ORB/VWAP triggers work, exhaustions & sweeps blocked, stop losses realistic, strike selection untouched');
