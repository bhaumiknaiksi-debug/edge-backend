'use strict';

/**
 * Entry engine.
 *
 * Converts a qualified setup into a conditional execution plan.
 * It does not predict future prices. "READY_TO_ENTER" means the current
 * snapshot satisfies the engine's trigger conditions; otherwise the setup
 * remains WAIT_FOR_TRIGGER.
 *
 * Premium zones are execution zones derived from the current LTP/bid/ask.
 * They are not guarantees of fill.
 */

function n(v) {
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
}

function round(v, dp = 2) {
  return Number(v.toFixed(dp));
}

function validQuote(leg) {
  return leg && n(leg.bid) !== null && n(leg.ask) !== null &&
    n(leg.bid) >= 0 && n(leg.ask) >= n(leg.bid);
}

function creditQuote(tradeLegs) {
  if (tradeLegs.ceShort && tradeLegs.ceLong && tradeLegs.peShort && tradeLegs.peLong &&
      validQuote(tradeLegs.ceShort) && validQuote(tradeLegs.ceLong) &&
      validQuote(tradeLegs.peShort) && validQuote(tradeLegs.peLong)) {
    const executable = n(tradeLegs.ceShort.bid) - n(tradeLegs.ceLong.ask) +
      n(tradeLegs.peShort.bid) - n(tradeLegs.peLong.ask);
    const indicative = n(tradeLegs.netCredit);
    if (executable > 0 && indicative !== null && indicative > 0) {
      return { executable: round(executable), indicative: round(indicative), spreadCost: round(Math.max(0, indicative - executable)) };
    }
  }

  const shortLeg = tradeLegs.sellLeg;
  const longLeg = tradeLegs.buyLeg;
  if (!validQuote(shortLeg) || !validQuote(longLeg)) return null;

  const executable = n(shortLeg.bid) - n(longLeg.ask);
  const indicative = n(tradeLegs.netCredit);
  if (executable <= 0 || indicative === null || indicative <= 0) return null;

  return {
    executable: round(executable),
    indicative: round(indicative),
    spreadCost: round(Math.max(0, indicative - executable))
  };
}

function verticalDebitQuote(tradeLegs) {
  if (!validQuote(tradeLegs?.buyLeg) || !validQuote(tradeLegs?.sellLeg)) return null;
  const executable=n(tradeLegs.buyLeg.ask)-n(tradeLegs.sellLeg.bid);
  const indicative=n(tradeLegs.netDebit);
  if (executable<=0 || indicative===null || indicative<=0) return null;
  return {executable:round(executable),indicative:round(indicative),spreadCost:round(Math.max(0,executable-indicative))};
}

function debitQuote(tradeLegs) {
  const leg = tradeLegs.buyLeg;
  if (!validQuote(leg)) return null;

  return {
    executable: round(n(leg.ask)),
    indicative: round(n(leg.premium)),
    bid: round(n(leg.bid))
  };
}

function legLiquidity(leg) {
  if (!validQuote(leg)) return { ok:false, reason:'VALID_BID_ASK_REQUIRED' };
  const bid=n(leg.bid), ask=n(leg.ask);
  if (bid <= 0 || ask <= 0) return { ok:false, reason:'POSITIVE_BID_ASK_REQUIRED', bid, ask };
  const spread=ask-bid;
  const spreadPct=ask>0 ? spread/ask*100 : Infinity;
  const ok=spread<=5 && spreadPct<=10;
  return { ok, bid:round(bid), ask:round(ask), spread:round(spread), spreadPct:round(spreadPct), reason:ok?'LIQUID':'SPREAD_TOO_WIDE' };
}

function evaluateLiquidity(strategy, tradeLegs) {
  if (!tradeLegs) return { ok:false, reason:'TRADE_LEGS_UNAVAILABLE', legs:[] };
  let legs=[];
  if (strategy==='IRON_CONDOR') legs=[tradeLegs.ceShort,tradeLegs.ceLong,tradeLegs.peShort,tradeLegs.peLong];
  else if (strategy==='LONG_CALL'||strategy==='LONG_PUT') legs=[tradeLegs.buyLeg];
  else legs=[tradeLegs.buyLeg,tradeLegs.sellLeg];
  const checks=legs.filter(Boolean).map(legLiquidity);
  if (!checks.length || checks.length !== legs.filter(Boolean).length) return { ok:false, reason:'QUOTE_UNAVAILABLE', legs:checks };
  const bad=checks.find(x=>!x.ok);
  return { ok:!bad, reason:bad?.reason||'LIQUID', maxSpreadPct:round(Math.max(...checks.map(x=>x.spreadPct))), legs:checks };
}

function flowLabel(features) {
  return features?.optionFlow?.aggregate?.label || 'UNAVAILABLE';
}

function structuralAnchorTrigger({ strategy, spot, support, resistance, features, chartIntelligence, setupFeatures }) {
  const s = n(spot);
  const sup = n(support);
  const res = n(resistance);
  const isBull = strategy === 'LONG_CALL' || strategy === 'BULL_CALL_SPREAD';
  const trend5 = n(features?.trend5mPct);
  const trend15 = n(features?.trend15mPct);
  const trend30 = n(features?.trend30mPct);
  const session = n(features?.sessionChangePct);
  const flow = flowLabel(features);
  const bullishFlow = flow === 'BULLISH_FLOW';
  const bearishFlow = flow === 'BEARISH_FLOW';

  const hasStructure = !!(setupFeatures || chartIntelligence);
  if (!hasStructure) {
    if (isBull) {
      const reclaim = res !== null && s >= res;
      const momentum = (trend30 !== null && trend30 > 0) || (session !== null && session > 0) || bullishFlow;
      return {
        ready: reclaim && momentum,
        reclaim,
        breakdown: false,
        momentum,
        triggerBasis: 'CHAIN_RESISTANCE_FALLBACK',
        anchorName: res !== null ? 'RESISTANCE' : null,
        anchorLevel: res,
        invalidationLevel: sup,
        extensionPoints: res !== null ? round(s - res) : null,
        maxExtensionPoints: null,
        exhausted: false,
        falseBreakGuarded: false,
        vwapPullback: false,
        reason: reclaim && momentum
          ? (strategy === 'BULL_CALL_SPREAD' ? 'Bullish structure confirmed.' : 'Resistance reclaimed with directional confirmation.')
          : (strategy === 'BULL_CALL_SPREAD' ? 'Debit spread needs breakout confirmation.' : 'Breakout confirmation is still required.')
      };
    }
    const breakdown = sup !== null && s <= sup;
    const momentum = (trend30 !== null && trend30 < 0) || (session !== null && session < 0) || bearishFlow;
    return {
      ready: breakdown && momentum,
      reclaim: false,
      breakdown,
      momentum,
      triggerBasis: 'CHAIN_SUPPORT_FALLBACK',
      anchorName: sup !== null ? 'SUPPORT' : null,
      anchorLevel: sup,
      invalidationLevel: res,
      extensionPoints: sup !== null ? round(sup - s) : null,
      maxExtensionPoints: null,
      exhausted: false,
      falseBreakGuarded: false,
      vwapPullback: false,
      reason: breakdown && momentum
        ? (strategy === 'BEAR_PUT_SPREAD' ? 'Bearish structure confirmed.' : 'Support broken with directional confirmation.')
        : (strategy === 'BEAR_PUT_SPREAD' ? 'Debit spread needs breakdown confirmation.' : 'Breakdown confirmation is still required.')
    };
  }

  const or = setupFeatures?.openingRange || {};
  const vw = setupFeatures?.vwap || {};
  const atr = n(setupFeatures?.atr?.value) ?? n(chartIntelligence?.technicals?.atr);
  const maxExt = atr !== null && atr > 0 ? round(Math.max(35, Math.min(100, atr * 2.5))) : 75;
  const minStopGap = atr !== null && atr > 0 ? Math.max(12, Math.min(35, atr * 0.6)) : 15;
  const s5 = chartIntelligence?.structure?.fiveMinute || {};
  const s15 = chartIntelligence?.structure?.fifteenMinute || {};
  const prevDay = chartIntelligence?.previousDay || {};
  const cpr = chartIntelligence?.cpr?.daily || {};
  const events = Array.isArray(chartIntelligence?.levelEvents) ? chartIntelligence.levelEvents : [];
  const verdict = chartIntelligence?.verdict || null;
  const vwVal = vw.available ? n(vw.value) : null;
  const vwDist = vw.available ? n(vw.distancePct) : null;
  const vwSlope = vw.available ? n(vw.slope) : null;

  if (isBull) {
    const anchors = [
      or.available && n(or.high) !== null && n(or.low) !== null && n(or.high) > n(or.low)
        ? { name: 'ORB_HIGH', level: n(or.high), invalidation: n(or.low) } : null,
      n(s15.lastSwingHigh) !== null ? { name: 'SWING_15M_HIGH', level: n(s15.lastSwingHigh), invalidation: n(s15.lastSwingLow) } : null,
      n(s5.lastSwingHigh) !== null ? { name: 'SWING_5M_HIGH', level: n(s5.lastSwingHigh), invalidation: n(s5.lastSwingLow) } : null,
      n(prevDay.high) !== null ? { name: 'PDH', level: n(prevDay.high), invalidation: n(prevDay.low) } : null,
      n(cpr.tc) !== null ? { name: 'CPR_TC', level: n(cpr.tc), invalidation: n(cpr.bc) } : null
    ].filter(Boolean);

    const broken = anchors
      .filter(a => s > a.level)
      .map(a => ({ ...a, ext: round(s - a.level) }))
      .sort((a, b) => a.ext - b.ext);

    const orbActive = broken.find(a => a.name === 'ORB_HIGH' && a.ext <= maxExt) || null;
    const activeBreak = orbActive || broken.find(a => a.ext <= maxExt) || null;
    const exhaustedOnly = !activeBreak && broken.length > 0;
    const retestConfirmed = events.some(e => e?.type === 'RETEST_HELD_ABOVE' && n(e.value) !== null && s >= n(e.value) && s - n(e.value) <= maxExt);
    const sweepRejected = events.some(e => (e?.type === 'LIQUIDITY_SWEEP_HIGH' || e?.type === 'BEARISH_REJECTION') && n(e.value) !== null && Math.abs(s - n(e.value)) <= maxExt * 0.6);
    const counterShortTrend = trend5 !== null && trend5 < -0.15;
    const falseBreakGuarded = sweepRejected || counterShortTrend || verdict === 'BEARISH';

    const vwapPullback = vw.available && vwVal !== null && s > vwVal &&
      vwDist !== null && vwDist >= 0 && vwDist <= 0.40 &&
      (vwSlope === null || vwSlope >= 0) &&
      trend5 !== null && trend5 > 0 && trend15 !== null && trend15 > 0;

    const overExtendedVwap = vwDist !== null && vwDist > 0.65;
    const exhausted = (exhaustedOnly && overExtendedVwap) || (activeBreak === null && broken.length > 0 && overExtendedVwap);
    const reclaim = !exhausted && !falseBreakGuarded && (!!activeBreak || retestConfirmed || vwapPullback);
    const momentum = (trend5 !== null && trend5 > 0) || (trend15 !== null && trend15 > 0) ||
      (trend30 !== null && trend30 > 0) || (session !== null && session > 0) || bullishFlow;

    const protectionCandidates = [
      activeBreak?.invalidation,
      vwVal,
      n(s5.lastSwingLow),
      n(s15.lastSwingLow),
      n(or.low),
      n(cpr.pivot),
      n(cpr.bc),
      sup
    ].filter(v => v !== null && v < s - minStopGap).sort((a, b) => b - a);

    const basis = vwapPullback && !activeBreak ? 'VWAP_PULLBACK'
      : activeBreak?.name === 'ORB_HIGH' ? 'ORB_BREAKOUT'
      : retestConfirmed ? 'RETEST_HOLD'
      : activeBreak ? 'STRUCTURE_BREAK' : 'WAIT_ANCHOR';

    return {
      ready: reclaim && momentum,
      reclaim,
      breakdown: false,
      momentum,
      triggerBasis: basis,
      anchorName: activeBreak?.name || (vwapPullback ? 'VWAP' : broken[0]?.name || null),
      anchorLevel: activeBreak?.level ?? (vwapPullback ? vwVal : broken[0]?.level ?? null),
      invalidationLevel: protectionCandidates[0] ?? sup,
      extensionPoints: activeBreak ? activeBreak.ext : (broken[0] ? broken[0].ext : null),
      maxExtensionPoints: maxExt,
      exhausted,
      falseBreakGuarded,
      vwapPullback,
      reason: falseBreakGuarded
        ? 'Recent sweep/rejection or bearish momentum; wait for clean bullish acceptance.'
        : exhausted
          ? 'Price is overextended above breakout structure; wait for VWAP or support pullback.'
          : !(reclaim && momentum)
            ? 'Wait for an anchored structure break or VWAP pullback with momentum confirmation.'
            : 'Anchored bullish structure confirmed with momentum acceptance.'
    };
  }

  // Bearish symmetrical structural anchor evaluation (LONG_PUT / BEAR_PUT_SPREAD)
  const anchors = [
    or.available && n(or.low) !== null && n(or.high) !== null && n(or.high) > n(or.low)
      ? { name: 'ORB_LOW', level: n(or.low), invalidation: n(or.high) } : null,
    n(s15.lastSwingLow) !== null ? { name: 'SWING_15M_LOW', level: n(s15.lastSwingLow), invalidation: n(s15.lastSwingHigh) } : null,
    n(s5.lastSwingLow) !== null ? { name: 'SWING_5M_LOW', level: n(s5.lastSwingLow), invalidation: n(s5.lastSwingHigh) } : null,
    n(prevDay.low) !== null ? { name: 'PDL', level: n(prevDay.low), invalidation: n(prevDay.high) } : null,
    n(cpr.bc) !== null ? { name: 'CPR_BC', level: n(cpr.bc), invalidation: n(cpr.tc) } : null
  ].filter(Boolean);

  const broken = anchors
    .filter(a => s < a.level)
    .map(a => ({ ...a, ext: round(a.level - s) }))
    .sort((a, b) => a.ext - b.ext);

  const orbActive = broken.find(a => a.name === 'ORB_LOW' && a.ext <= maxExt) || null;
  const activeBreak = orbActive || broken.find(a => a.ext <= maxExt) || null;
  const exhaustedOnly = !activeBreak && broken.length > 0;
  const retestConfirmed = events.some(e => e?.type === 'RETEST_HELD_BELOW' && n(e.value) !== null && s <= n(e.value) && n(e.value) - s <= maxExt);
  const sweepRejected = events.some(e => (e?.type === 'LIQUIDITY_SWEEP_LOW' || e?.type === 'BULLISH_REJECTION') && n(e.value) !== null && Math.abs(n(e.value) - s) <= maxExt * 0.6);
  const counterShortTrend = trend5 !== null && trend5 > 0.15;
  const falseBreakGuarded = sweepRejected || counterShortTrend || verdict === 'BULLISH';

  const vwapPullback = vw.available && vwVal !== null && s < vwVal &&
    vwDist !== null && vwDist <= 0 && vwDist >= -0.40 &&
    (vwSlope === null || vwSlope <= 0) &&
    trend5 !== null && trend5 < 0 && trend15 !== null && trend15 < 0;

  const overExtendedVwap = vwDist !== null && vwDist < -0.65;
  const exhausted = (exhaustedOnly && overExtendedVwap) || (activeBreak === null && broken.length > 0 && overExtendedVwap);
  const breakdown = !exhausted && !falseBreakGuarded && (!!activeBreak || retestConfirmed || vwapPullback);
  const momentum = (trend5 !== null && trend5 < 0) || (trend15 !== null && trend15 < 0) ||
    (trend30 !== null && trend30 < 0) || (session !== null && session < 0) || bearishFlow;

  const protectionCandidates = [
    activeBreak?.invalidation,
    vwVal,
    n(s5.lastSwingHigh),
    n(s15.lastSwingHigh),
    n(or.high),
    n(cpr.pivot),
    n(cpr.tc),
    res
  ].filter(v => v !== null && v > s + minStopGap).sort((a, b) => a - b);

  const basis = vwapPullback && !activeBreak ? 'VWAP_PULLBACK'
    : activeBreak?.name === 'ORB_LOW' ? 'ORB_BREAKDOWN'
    : retestConfirmed ? 'RETEST_HOLD'
    : activeBreak ? 'STRUCTURE_BREAK' : 'WAIT_ANCHOR';

  return {
    ready: breakdown && momentum,
    reclaim: false,
    breakdown,
    momentum,
    triggerBasis: basis,
    anchorName: activeBreak?.name || (vwapPullback ? 'VWAP' : broken[0]?.name || null),
    anchorLevel: activeBreak?.level ?? (vwapPullback ? vwVal : broken[0]?.level ?? null),
    invalidationLevel: protectionCandidates[0] ?? res,
    extensionPoints: activeBreak ? activeBreak.ext : (broken[0] ? broken[0].ext : null),
    maxExtensionPoints: maxExt,
    exhausted,
    falseBreakGuarded,
    vwapPullback,
    reason: falseBreakGuarded
      ? 'Recent sweep/rejection or bullish counter-trend; wait for clean bearish acceptance.'
      : exhausted
        ? 'Price is overextended below breakdown structure; wait for VWAP or resistance pullback.'
        : !(breakdown && momentum)
          ? 'Wait for an anchored structure breakdown or VWAP pullback with negative momentum.'
          : 'Anchored bearish breakdown confirmed with momentum acceptance.'
  };
}

function buildTrigger({ strategy, spot, support, resistance, ceWall, peWall, regime, features, tradeLegs, chartIntelligence = null, setupFeatures = null }) {
  const s = n(spot);
  const sup = n(support);
  const res = n(resistance);
  const ce = n(ceWall);
  const pe = n(peWall);
  const trend = n(features?.trend30mPct);
  const session = n(features?.sessionChangePct);
  const flow = flowLabel(features);
  const bearishFlow = flow === 'BEARISH_FLOW';
  const bullishFlow = flow === 'BULLISH_FLOW';
  const mixedFlow = flow === 'MIXED_FLOW' || flow === 'UNAVAILABLE';

  if ([s, sup, res].some(v => v === null)) {
    return { status: 'WAIT_FOR_TRIGGER', trigger: 'Price structure unavailable', reason: 'Missing support/resistance data.' };
  }

  if (strategy === 'BEAR_CALL_SPREAD') {
    const shortStrike = n(tradeLegs?.sellLeg?.strike);
    const belowShort = tradeShortCondition(s, shortStrike);
    const bearishConfirmation = (trend !== null && trend <= 0) || (session !== null && session <= 0) || bearishFlow;
    const rejectionZone = ce !== null && s <= ce && s >= res;
    const ready = belowShort && bearishConfirmation;
    return {
      status: ready ? 'READY_TO_ENTER' : 'WAIT_FOR_TRIGGER',
      trigger: belowShort
        ? 'Spot remains below the short-call resistance with bearish confirmation.'
        : 'Wait for rejection below the short-call resistance.',
      reason: ready ? 'Price and directional evidence are aligned.' :
        rejectionZone ? 'Spot is near resistance; wait for confirmation.' :
        'Short-call resistance has not produced a confirmed rejection.',
      evidence: { belowShort, bearishConfirmation, rejectionZone, flow, trend30mPct: trend }
    };
  }

  if (strategy === 'BULL_PUT_SPREAD') {
    const shortStrike = n(tradeLegs?.sellLeg?.strike);
    const aboveShort = shortStrike !== null ? s > shortStrike : (pe !== null ? s > pe : s > sup);
    const bullishConfirmation = (trend !== null && trend >= 0) || (session !== null && session >= 0) || bullishFlow;
    const supportHold = s >= sup;
    const ready = aboveShort && supportHold && bullishConfirmation;
    return {
      status: ready ? 'READY_TO_ENTER' : 'WAIT_FOR_TRIGGER',
      trigger: ready
        ? 'Spot is holding support with bullish confirmation.'
        : 'Wait for a confirmed support hold before selling the put spread.',
      reason: ready ? 'Price and directional evidence are aligned.' :
        s < sup ? 'Support is under pressure; no entry until it is reclaimed/held.' :
        'Support hold lacks sufficient confirmation.',
      evidence: { aboveShort, supportHold, bullishConfirmation, flow, trend30mPct: trend }
    };
  }

  if (strategy === 'BULL_CALL_SPREAD' || strategy === 'LONG_CALL') {
    const ev = structuralAnchorTrigger({ strategy, spot: s, support: sup, resistance: res, features, chartIntelligence, setupFeatures });
    return {
      status: ev.ready ? 'READY_TO_ENTER' : 'WAIT_FOR_TRIGGER',
      invalidationLevel: ev.invalidationLevel,
      trigger: ev.anchorName
        ? `Anchored bullish trigger around ${ev.anchorName}${ev.anchorLevel !== null ? ' ' + ev.anchorLevel : ''}.`
        : (strategy === 'BULL_CALL_SPREAD'
          ? 'Wait for resistance reclaim with positive momentum before paying the debit.'
          : 'Wait for spot to reclaim resistance with positive momentum.'),
      reason: ev.reason,
      evidence: {
        reclaim: ev.reclaim,
        momentum: ev.momentum,
        flow,
        trend30mPct: trend,
        triggerBasis: ev.triggerBasis,
        anchorName: ev.anchorName,
        anchorLevel: ev.anchorLevel,
        invalidationLevel: ev.invalidationLevel,
        extensionPoints: ev.extensionPoints,
        maxExtensionPoints: ev.maxExtensionPoints,
        exhausted: ev.exhausted,
        falseBreakGuarded: ev.falseBreakGuarded,
        vwapPullback: ev.vwapPullback
      }
    };
  }

  if (strategy === 'BEAR_PUT_SPREAD' || strategy === 'LONG_PUT') {
    const ev = structuralAnchorTrigger({ strategy, spot: s, support: sup, resistance: res, features, chartIntelligence, setupFeatures });
    return {
      status: ev.ready ? 'READY_TO_ENTER' : 'WAIT_FOR_TRIGGER',
      invalidationLevel: ev.invalidationLevel,
      trigger: ev.anchorName
        ? `Anchored bearish trigger around ${ev.anchorName}${ev.anchorLevel !== null ? ' ' + ev.anchorLevel : ''}.`
        : (strategy === 'BEAR_PUT_SPREAD'
          ? 'Wait for support break with negative momentum before paying the debit.'
          : 'Wait for spot to break support with negative momentum.'),
      reason: ev.reason,
      evidence: {
        breakdown: ev.breakdown,
        momentum: ev.momentum,
        flow,
        trend30mPct: trend,
        triggerBasis: ev.triggerBasis,
        anchorName: ev.anchorName,
        anchorLevel: ev.anchorLevel,
        invalidationLevel: ev.invalidationLevel,
        extensionPoints: ev.extensionPoints,
        maxExtensionPoints: ev.maxExtensionPoints,
        exhausted: ev.exhausted,
        falseBreakGuarded: ev.falseBreakGuarded,
        vwapPullback: ev.vwapPullback
      }
    };
  }

  if (strategy === 'IRON_CONDOR') {
    const insideRange = pe !== null && ce !== null && s > pe && s < ce;
    const nonDirectional = mixedFlow || (!bullishFlow && !bearishFlow);
    const ready = insideRange && nonDirectional;
    return {
      status: ready ? 'READY_TO_ENTER' : 'WAIT_FOR_TRIGGER',
      trigger: 'Spot remains between short strikes without a directional flow imbalance.',
      reason: ready ? 'Range conditions are present.' : 'Wait for range stability; avoid entry during directional expansion.',
      evidence: { insideRange, nonDirectional, flow }
    };
  }

  return { status: 'WAIT_FOR_TRIGGER', trigger: 'No entry rule for this strategy.', reason: 'Strategy is not entry-engine compatible.' };
}

function tradeShortCondition(spot, shortStrike) {
  return shortStrike === null ? false : spot < shortStrike;
}

function buildPremiumZone(strategy, tradeLegs) {
  if (!tradeLegs) return { available:false, reason:'Trade legs unavailable.' };

  if (strategy === 'BEAR_CALL_SPREAD' || strategy === 'BULL_PUT_SPREAD' || strategy === 'IRON_CONDOR') {
    const q=creditQuote(tradeLegs);
    if(q) return {available:true,type:'NET_CREDIT',current:q.executable,acceptableMin:round(q.executable*0.95),acceptableMax:null,doNotChaseBelow:round(q.executable*0.95),indicative:q.indicative,basis:'Current executable credit is short bid minus protection ask; minimum acceptable credit is 95% of the captured executable quote.'};
    const current=n(tradeLegs.netCredit);
    if(current!==null&&current>0) return {available:true,type:'NET_CREDIT',current:round(current),acceptableMin:round(current*0.97),acceptableMax:null,doNotChaseBelow:round(current*0.97),indicativeOnly:true,basis:'Bid/ask unavailable; current net credit is indicative.'};
  }

  if (strategy === 'BULL_CALL_SPREAD' || strategy === 'BEAR_PUT_SPREAD') {
    const q=verticalDebitQuote(tradeLegs);
    if(q) return {available:true,type:'NET_DEBIT',current:q.executable,acceptableMin:null,acceptableMax:round(q.executable*1.05),doNotChaseAbove:round(q.executable*1.05),indicative:q.indicative,basis:'Current executable debit is long ask minus short bid; do-not-chase ceiling is 5% above the captured executable quote.'};
    const current=n(tradeLegs.netDebit);
    if(current!==null&&current>0) return {available:true,type:'NET_DEBIT',current:round(current),acceptableMin:null,acceptableMax:round(current*1.08),doNotChaseAbove:round(current*1.08),indicativeOnly:true,basis:'Bid/ask unavailable; current net debit is indicative.'};
  }

  if (strategy === 'LONG_CALL' || strategy === 'LONG_PUT') {
    const q=debitQuote(tradeLegs);
    if(q) return {available:true,type:'PREMIUM_DEBIT',current:q.executable,acceptableMin:null,acceptableMax:round(q.executable*1.05),doNotChaseAbove:round(q.executable*1.05),ltp:q.indicative,bid:q.bid,basis:'Current executable price is the ask; do-not-chase ceiling is 5% above the captured ask.'};
    const current=n(tradeLegs.buyLeg?.premium);
    if(current!==null&&current>0) return {available:true,type:'PREMIUM_DEBIT',current:round(current),acceptableMin:null,acceptableMax:round(current*1.08),doNotChaseAbove:round(current*1.08),indicativeOnly:true,basis:'Bid/ask unavailable; current premium is indicative.'};
  }
  return {available:false,reason:'Premium data unavailable.'};
}

function evaluateExecution(strategy,premium){
  if(!premium?.available) return {status:'PRICE_UNAVAILABLE',executable:false,current:null,reason:premium?.reason||'Executable quote unavailable.'};
  const current=n(premium.current);
  if(current===null) return {status:'PRICE_UNAVAILABLE',executable:false,current:null,reason:'Executable quote unavailable.'};
  const credit=strategy==='BEAR_CALL_SPREAD'||strategy==='BULL_PUT_SPREAD'||strategy==='IRON_CONDOR';
  if(credit){
    const floor=n(premium.acceptableMin??premium.doNotChaseBelow);
    const ok=floor===null||current>=floor;
    return {status:ok?'PRICE_OK':'PRICE_TOO_LOW',executable:ok,current,acceptableMin:floor,acceptableMax:null,reason:ok?'Executable credit is acceptable.':'Credit has fallen below the minimum acceptable level.'};
  }
  const ceiling=n(premium.acceptableMax??premium.doNotChaseAbove);
  const ok=ceiling===null||current<=ceiling;
  return {status:ok?'PRICE_OK':'PRICE_TOO_HIGH',executable:ok,current,acceptableMin:null,acceptableMax:ceiling,reason:ok?'Executable debit is acceptable.':'Premium is above the do-not-chase ceiling.'};
}

function calculateValidity(strategy, dte, marketPhase, minutesRemaining = null) {
  if (marketPhase !== 'OPEN') return { validForMinutes: 0, maxHoldMinutes: 0, sessionCapped: false };
  let base;
  if (dte <= 0) base = { validForMinutes: 10, maxHoldMinutes: 60 };
  else if (strategy === 'IRON_CONDOR') base = { validForMinutes: 20, maxHoldMinutes: 150 };
  else if (strategy === 'BEAR_CALL_SPREAD' || strategy === 'BULL_PUT_SPREAD' || strategy === 'BULL_CALL_SPREAD' || strategy === 'BEAR_PUT_SPREAD') base = { validForMinutes: 15, maxHoldMinutes: 120 };
  else base = { validForMinutes: 10, maxHoldMinutes: 90 };

  if (minutesRemaining === null || minutesRemaining === undefined || !Number.isFinite(Number(minutesRemaining))) return { ...base, sessionCapped: false };
  const remaining = Math.max(0, Math.floor(Number(minutesRemaining)));
  return {
    validForMinutes: Math.min(base.validForMinutes, remaining),
    maxHoldMinutes: Math.min(base.maxHoldMinutes, remaining),
    sessionCapped: remaining < base.maxHoldMinutes,
    minutesRemaining: remaining
  };
}

function buildEntryPlan(input) {
  const {
    strategy, spot, support, resistance, ceWall, peWall, expectedMove,
    tradeLegs, regime, features, marketPhase, dte, minutesRemaining,
    chartIntelligence = null, setupFeatures = null
  } = input;

  if (!strategy || strategy === 'WAIT' || !tradeLegs) {
    return {
      status: 'NO_ENTRY',
      type: 'NONE',
      reason: 'No qualified trade structure.'
    };
  }

  const trigger = buildTrigger({
    strategy, spot, support, resistance, ceWall, peWall, regime, features,
    tradeLegs, chartIntelligence, setupFeatures
  });

  const premium = buildPremiumZone(strategy, tradeLegs);
  const timingBase = calculateValidity(strategy, dte, marketPhase, minutesRemaining);
  const execution = evaluateExecution(strategy, premium);
  const liquidity = evaluateLiquidity(strategy, tradeLegs);
  const triggerReady = trigger.status === 'READY_TO_ENTER';
  const priceReady = execution.executable;
  const liquidityReady = liquidity.ok;
  const finalStatus = triggerReady && priceReady && liquidityReady ? 'READY_TO_ENTER' :
    triggerReady && priceReady && !liquidityReady ? 'WAIT_FOR_LIQUIDITY' :
    triggerReady && !priceReady ? 'WAIT_FOR_PRICE' : 'WAIT_FOR_TRIGGER';
  const timing = {
    ...timingBase,
    validForMinutes: triggerReady ? timingBase.validForMinutes : null,
    validityStarts: triggerReady ? 'TRIGGER_CONFIRMED' : 'AFTER_TRIGGER'
  };
  const displayState = finalStatus === 'READY_TO_ENTER' ? 'BUY_NOW' :
    finalStatus === 'WAIT_FOR_LIQUIDITY' ? 'TRIGGER_HIT_LIQUIDITY_BAD' :
    finalStatus === 'WAIT_FOR_PRICE' ? 'TRIGGER_HIT_PRICE_BAD' :
    priceReady ? 'PRICE_OK_WAITING_TRIGGER' : 'WAITING_TRIGGER_AND_PRICE';

  const invalidation = [];
  const s = n(spot);
  if (strategy === 'BEAR_CALL_SPREAD' && n(tradeLegs.sellLeg?.strike) !== null) {
    invalidation.push('Spot sustains above short call ' + tradeLegs.sellLeg.strike);
  } else if (strategy === 'BULL_PUT_SPREAD' && n(tradeLegs.sellLeg?.strike) !== null) {
    invalidation.push('Spot sustains below short put ' + tradeLegs.sellLeg.strike);
  } else if (strategy === 'BULL_CALL_SPREAD') {
    invalidation.push('Spot loses the reclaimed bullish structure');
  } else if (strategy === 'BEAR_PUT_SPREAD') {
    invalidation.push('Spot reclaims the broken bearish structure');
  } else if (strategy === 'LONG_CALL') {
    invalidation.push(trigger.invalidationLevel ? 'Spot breaks below structural invalidation ' + Math.round(trigger.invalidationLevel) : 'Spot loses the reclaimed resistance/support structure');
  } else if (strategy === 'LONG_PUT') {
    invalidation.push(trigger.invalidationLevel ? 'Spot reclaims above structural invalidation ' + Math.round(trigger.invalidationLevel) : 'Spot reclaims the broken support/resistance structure');
  } else if (strategy === 'IRON_CONDOR') {
    invalidation.push('Spot exits the short-strike range with directional flow');
  }

  return {
    status: finalStatus,
    displayState,
    triggerStatus: trigger.status,
    triggerReady,
    execution,
    priceReady,
    liquidity,
    liquidityReady,
    type: strategy === 'LONG_CALL' || strategy === 'LONG_PUT' ? 'PREMIUM_ZONE' : (strategy === 'BULL_CALL_SPREAD' || strategy === 'BEAR_PUT_SPREAD' ? 'NET_DEBIT_ZONE' : 'NET_CREDIT_ZONE'),
    trigger: trigger.trigger,
    reason: finalStatus === 'READY_TO_ENTER' ? 'Trigger, executable price, and liquidity are acceptable.' :
      (finalStatus === 'WAIT_FOR_LIQUIDITY' ? 'Trigger and price are valid, but bid/ask liquidity is not acceptable.' :
      (finalStatus === 'WAIT_FOR_PRICE' ? execution.reason : trigger.reason)),
    evidence: trigger.evidence,
    premium,
    timing,
    invalidation,
    snapshot: {
      spot: s,
      support: n(support),
      resistance: n(resistance),
      invalidationLevel: n(trigger.invalidationLevel),
      expectedMoveLow: n(expectedMove?.low),
      expectedMoveHigh: n(expectedMove?.high),
      regime: regime?.direction || null
    }
  };
}

module.exports = { buildEntryPlan };
