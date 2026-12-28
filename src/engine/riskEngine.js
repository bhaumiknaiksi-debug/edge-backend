'use strict';

/**
 * Risk engine.
 *
 * Converts an already-selected option structure into a deterministic,
 * quote/structure-aware risk plan. It does not size positions and it does
 * not predict prices. Missing market inputs remain unavailable.
 */

function n(v) {
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
}

function round(v, dp = 2) {
  return Number(v.toFixed(dp));
}

function positive(v) {
  return v !== null && v > 0;
}

function creditStructure(tradeLegs) {
  if (!tradeLegs) return null;

  if (tradeLegs.sellLeg && tradeLegs.buyLeg) {
    const short = n(tradeLegs.sellLeg.strike);
    const long = n(tradeLegs.buyLeg.strike);
    const credit = n(tradeLegs.netCredit);
    if (short === null || long === null || credit === null) return null;
    const width = Math.abs(long - short);
    if (!positive(width) || !positive(credit)) return null;
    return {
      credit,
      width,
      maxLoss: Math.max(0, width - credit),
      direction: tradeLegs.sellLeg.type === 'CE' ? 'BEARISH' : 'BULLISH',
      shortStrike: short,
      longStrike: long,
      breakeven: n(tradeLegs.breakeven)
    };
  }

  if (tradeLegs.ceShort && tradeLegs.ceLong && tradeLegs.peShort && tradeLegs.peLong) {
    const credit = n(tradeLegs.netCredit);
    const ceWidth = n(tradeLegs.ceLong.strike) - n(tradeLegs.ceShort.strike);
    const peWidth = n(tradeLegs.peShort.strike) - n(tradeLegs.peLong.strike);
    if (!positive(credit) || !positive(ceWidth) || !positive(peWidth)) return null;
    return {
      credit,
      width: Math.max(ceWidth, peWidth),
      maxLoss: Math.max(ceWidth, peWidth) - credit,
      direction: 'RANGE',
      ceShort: n(tradeLegs.ceShort.strike),
      ceLong: n(tradeLegs.ceLong.strike),
      peShort: n(tradeLegs.peShort.strike),
      peLong: n(tradeLegs.peLong.strike),
      breakevenLow: n(tradeLegs.breakevenLow),
      breakevenHigh: n(tradeLegs.breakevenHigh)
    };
  }

  return null;
}

function creditRisk(strategy, tradeLegs) {
  const s = creditStructure(tradeLegs);
  if (!s) return null;

  // Risk control is expressed in current spread debit. The stop is at
  // 50% of defined maximum loss beyond the entry credit, while targets
  // capture 50% and 75% of the collected credit. These are management
  // rules, not forecasts.
  const stopDebit = Math.min(s.width, s.credit + s.maxLoss * 0.50);
  const target1Debit = Math.max(0, s.credit * 0.50);
  const target2Debit = Math.max(0, s.credit * 0.25);

  const riskPoints = Math.max(0, stopDebit - s.credit);
  const reward1 = Math.max(0, s.credit - target1Debit);
  const reward2 = Math.max(0, s.credit - target2Debit);

  const plan = {
    model: 'DEFINED_RISK_CREDIT',
    entryCredit: round(s.credit),
    maxLossPoints: round(s.maxLoss),
    stop: {
      type: 'SPREAD_DEBIT',
      value: round(stopDebit),
      rule: 'Exit if the spread debit reaches the defined-risk management stop.'
    },
    target1: {
      type: 'SPREAD_DEBIT',
      value: round(target1Debit),
      profitPoints: round(reward1),
      rule: 'Take partial profit after 50% of entry credit has been captured.'
    },
    target2: {
      type: 'SPREAD_DEBIT',
      value: round(target2Debit),
      profitPoints: round(reward2),
      rule: 'Exit remaining risk after 75% of entry credit has been captured.'
    },
    rrTarget1: riskPoints > 0 ? round(reward1 / riskPoints) : null,
    rrTarget2: riskPoints > 0 ? round(reward2 / riskPoints) : null,
    breakeven: strategy === 'IRON_CONDOR'
      ? { low: s.breakevenLow, high: s.breakevenHigh }
      : { value: s.breakeven },
    structure: strategy === 'IRON_CONDOR'
      ? { ceShort: s.ceShort, ceLong: s.ceLong, peShort: s.peShort, peLong: s.peLong }
      : { shortStrike: s.shortStrike, longStrike: s.longStrike }
  };

  return plan;
}


function debitSpreadRisk(strategy, tradeLegs) {
  const debit=n(tradeLegs?.netDebit), buy=n(tradeLegs?.buyLeg?.strike), sell=n(tradeLegs?.sellLeg?.strike);
  if(!positive(debit)||buy===null||sell===null) return null;
  const width=Math.abs(sell-buy), maxProfit=Math.max(0,width-debit);
  if(!positive(width)||maxProfit<=0) return null;
  const stopDebit=Math.max(0.05,debit*0.50);
  const target1=Math.min(width,debit+maxProfit*0.50);
  const target2=Math.min(width,debit+maxProfit*0.75);
  const riskPoints=debit-stopDebit;
  return {
    model:'DEFINED_RISK_DEBIT',entryDebit:round(debit),maxLossPoints:round(debit),maxProfitPoints:round(maxProfit),
    stop:{type:'SPREAD_DEBIT',value:round(stopDebit),rule:'Exit if spread value loses 50% of entry debit or underlying thesis invalidates.'},
    target1:{type:'SPREAD_DEBIT',value:round(target1),profitPoints:round(target1-debit),rule:'Take partial profit after capturing 50% of maximum spread profit.'},
    target2:{type:'SPREAD_DEBIT',value:round(target2),profitPoints:round(target2-debit),rule:'Exit remaining risk after capturing 75% of maximum spread profit.'},
    rrTarget1:riskPoints>0?round((target1-debit)/riskPoints):null,
    rrTarget2:riskPoints>0?round((target2-debit)/riskPoints):null,
    breakeven:{value:n(tradeLegs.breakeven)},
    structure:{longStrike:buy,shortStrike:sell}
  };
}

function directionalRisk(strategy, tradeLegs, context) {
  const entry = n(tradeLegs?.buyLeg?.premium);
  const delta = Math.abs(n(tradeLegs?.legDelta));
  const spot = n(context?.spot);
  if (!positive(entry) || delta === null || spot === null) return null;

  const support = n(context?.support);
  const resistance = n(context?.resistance);
  const emLow = n(context?.expectedMove?.low);
  const emHigh = n(context?.expectedMove?.high);
  const peWall = n(context?.peWall);
  const ceWall = n(context?.ceWall);
  const triggerInv = n(context?.triggerInvalidation);
  const sf = context?.setupFeatures || null;
  const ci = context?.chartIntelligence || null;
  const atr = n(sf?.atr?.value) ?? n(ci?.technicals?.atr);
  const hasStructure = !!(sf || ci || triggerInv !== null);
  const minStopGap = atr !== null && atr > 0 ? Math.max(12, Math.min(35, atr * 0.6)) : 15;

  const cand = (level, basis) => level !== null ? { level, basis: `${basis} ${Math.round(level)}` } : null;
  const structuralDown = hasStructure ? [
    cand(triggerInv, 'Structure invalidation'),
    cand(n(sf?.vwap?.value), 'VWAP'),
    cand(n(sf?.openingRange?.low), 'ORB low'),
    cand(n(ci?.structure?.fiveMinute?.lastSwingLow), '5m swing low'),
    cand(n(ci?.structure?.fifteenMinute?.lastSwingLow), '15m swing low'),
    cand(n(ci?.cpr?.daily?.pivot), 'CPR pivot'),
    cand(n(ci?.cpr?.daily?.bc), 'CPR BC'),
    cand(n(ci?.previousDay?.low), 'PDL')
  ] : [];
  const structuralUp = hasStructure ? [
    cand(triggerInv, 'Structure invalidation'),
    cand(n(sf?.vwap?.value), 'VWAP'),
    cand(n(sf?.openingRange?.high), 'ORB high'),
    cand(n(ci?.structure?.fiveMinute?.lastSwingHigh), '5m swing high'),
    cand(n(ci?.structure?.fifteenMinute?.lastSwingHigh), '15m swing high'),
    cand(n(ci?.cpr?.daily?.pivot), 'CPR pivot'),
    cand(n(ci?.cpr?.daily?.tc), 'CPR TC'),
    cand(n(ci?.previousDay?.high), 'PDH')
  ] : [];

  const invDownList = [
    ...structuralDown.filter(c => c && c.level < spot - minStopGap),
    cand(support, 'Support'),
    cand(peWall, 'PE wall')
  ].filter(c => c && c.level < spot).sort((a, b) => b.level - a.level);

  const invUpList = [
    ...structuralUp.filter(c => c && c.level > spot + minStopGap),
    cand(resistance, 'Resistance'),
    cand(ceWall, 'CE wall')
  ].filter(c => c && c.level > spot).sort((a, b) => a.level - b.level);

  const chosenInv = strategy === 'LONG_CALL' ? invDownList[0] : invUpList[0];
  const targetUps = [cand(emHigh, 'EM high'), cand(ceWall, 'CE wall')].filter(c => c && c.level > spot);
  const targetDowns = [cand(emLow, 'EM low'), cand(peWall, 'PE wall')].filter(c => c && c.level < spot);

  const target1Obj = strategy === 'LONG_CALL'
    ? targetUps.slice().sort((a, b) => a.level - b.level)[0]
    : targetDowns.slice().sort((a, b) => b.level - a.level)[0];

  const target2Obj = strategy === 'LONG_CALL'
    ? targetUps.slice().sort((a, b) => b.level - a.level)[0]
    : targetDowns.slice().sort((a, b) => a.level - b.level)[0];

  if (!chosenInv || !target1Obj || !target2Obj) return null;

  const invalidation = chosenInv.level;
  const target1 = target1Obj.level;
  const target2 = target2Obj.level;
  const stopPremium = Math.max(0.05, entry - delta * Math.abs(spot - invalidation));
  const target1Premium = entry + delta * Math.abs(target1 - spot);
  const target2Premium = Math.max(target1Premium, entry + delta * Math.abs(target2 - spot));
  const riskPoints = Math.max(0, entry - stopPremium);

  return {
    model: 'STRUCTURE_DELTA',
    entryPremium: round(entry),
    stop: {
      type: 'PREMIUM',
      value: round(stopPremium),
      rule: 'Exit if option premium reaches the structure-derived stop or the underlying invalidation is breached.',
      underlying: invalidation,
      basis: chosenInv.basis
    },
    target1: {
      type: 'PREMIUM',
      value: round(target1Premium),
      underlying: target1,
      basis: target1Obj.basis,
      rule: 'Take partial profit at the first structural objective.'
    },
    target2: {
      type: 'PREMIUM',
      value: round(target2Premium),
      underlying: target2,
      basis: target2Obj.basis,
      rule: 'Exit remaining position at the second structural objective.'
    },
    rrTarget1: riskPoints > 0 ? round((target1Premium - entry) / riskPoints) : null,
    rrTarget2: riskPoints > 0 ? round((target2Premium - entry) / riskPoints) : null
  };
}

function buildRiskPlan({ strategy, tradeLegs, spot, support, resistance, peWall, ceWall, expectedMove, marketPhase, dte, setupFeatures = null, chartIntelligence = null, triggerInvalidation = null }) {
  if (!strategy || strategy === 'WAIT' || !tradeLegs) {
    return {
      status: 'UNAVAILABLE',
      reason: 'No qualified trade structure.'
    };
  }

  if (marketPhase !== 'OPEN') {
    return {
      status: 'CONDITIONAL',
      reason: 'Risk plan is defined but market is not OPEN; no live execution should occur.',
      marketPhase
    };
  }

  if (strategy === 'BEAR_CALL_SPREAD' || strategy === 'BULL_PUT_SPREAD' || strategy === 'IRON_CONDOR') {
    const plan = creditRisk(strategy, tradeLegs);
    if (!plan) return { status: 'UNAVAILABLE', reason: 'Insufficient quote/structure data for credit risk.' };
    return {
      status: 'READY',
      ...plan,
      maxHoldMinutes: strategy === 'IRON_CONDOR' ? 150 : (dte <= 0 ? 60 : 120)
    };
  }

  if (strategy === 'BULL_CALL_SPREAD' || strategy === 'BEAR_PUT_SPREAD') {
    const plan=debitSpreadRisk(strategy,tradeLegs);
    if(!plan) return {status:'UNAVAILABLE',reason:'Insufficient quote/structure data for debit spread risk.'};
    return {status:'READY',...plan,maxHoldMinutes:dte<=0?60:120};
  }

  if (strategy === 'LONG_CALL' || strategy === 'LONG_PUT') {
    const plan = directionalRisk(strategy, tradeLegs, {
      spot, support, resistance, peWall, ceWall, expectedMove, setupFeatures, chartIntelligence, triggerInvalidation
    });
    if (!plan) return { status: 'UNAVAILABLE', reason: 'Insufficient structural data for directional risk.' };
    return {
      status: 'READY',
      ...plan,
      maxHoldMinutes: dte <= 0 ? 60 : 90
    };
  }

  return { status: 'UNAVAILABLE', reason: 'Strategy has no risk model.' };
}

module.exports = { buildRiskPlan };
