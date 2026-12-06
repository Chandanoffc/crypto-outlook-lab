"use strict";

// ─── AlphaPulse Scoring Engine v2 ────────────────────────────────────────────
// 100-pt system across 4 real gates (Gate 5 / anti-spam removed from score).
// Anti-spam is a strict binary pre/post-filter in state/store.js.
//
// Gate 1 — Order Flow & Derivatives   45 pts  (+10 reallocated from Gate 5)
// Gate 2 — HTF Structure & Technicals 30 pts  (+5 reallocated from Gate 5)
// Gate 3 — Macro Regime               15 pts
// Gate 4 — Risk/Reward                10 pts  (pass/fail: < 2.0R = 0 pts)
//
// 3 Playbooks evaluated independently — a ticker qualifies if ANY scores >= 80:
//   A — Trend Pullback       (trending regimes)
//   B — Squeeze              (choppy/range, extreme funding)
//   C — Flush Reversal       (high-volatility OI flush)

const GATE_MAX = { orderFlow: 45, structure: 30, macro: 15, risk: 10 };

// ─── Funding Z-score ──────────────────────────────────────────────────────────

/**
 * Compute annualized funding APR and 30-day rolling Z-score.
 * Binance funds every 8h → 3x/day → annualize × 3 × 365.
 * Hyperliquid funds every 1h → 24x/day → annualize × 24 × 365.
 * We receive raw per-period rates; normalize to 8h-equivalent before comparing.
 */
function computeFundingStats(fundingHist, ticker) {
  if (!fundingHist || fundingHist.length < 2) {
    return { apr: 0, zScore: 0, current: 0, mean: 0, std: 0 };
  }

  // Hyperliquid uses 1h periods; everything else (Binance) uses 8h
  const isHL = ticker === "HYPE";
  const periodsPerDay = isHL ? 24 : 3;
  const annualizer = periodsPerDay * 365;

  const rates = fundingHist.map((f) => f.rate);
  const current = rates[rates.length - 1];
  const mean = rates.reduce((s, r) => s + r, 0) / rates.length;
  const variance = rates.reduce((s, r) => s + (r - mean) ** 2, 0) / rates.length;
  const std = Math.sqrt(variance);
  const zScore = std > 0 ? (current - mean) / std : 0;
  const apr = current * annualizer * 100; // in %

  return { apr, zScore, current, mean, std };
}

// ─── OI–Price–CVD Quadrant Matrix ────────────────────────────────────────────

function resolveOIQuadrant(priceDeltaPct, oiDeltaPct, cvdBias, fundingZScore) {
  const priceUp = priceDeltaPct > 1;
  const priceDown = priceDeltaPct < -1;
  const oiRising = oiDeltaPct > 2;
  const oiFalling = oiDeltaPct < -2;
  const cvdPos = cvdBias > 0.2;
  const cvdNeg = cvdBias < -0.2;
  const fundingNeg = fundingZScore < -1.5;
  const fundingPos = fundingZScore > 1.5;

  // Best squeeze setups
  if (priceDown && oiRising && fundingNeg) return { tag: "Short-Squeeze Fuel", pts: 14, dir: "LONG" };
  if (priceDown && oiRising && cvdPos)     return { tag: "Flush Absorption",    pts: 12, dir: "LONG" };
  if (priceUp  && oiRising && fundingPos)  return { tag: "Crowded Long",        pts: -4, dir: "SHORT" };
  if (priceUp  && oiRising && cvdPos)      return { tag: "Fresh Long Buildup",  pts: 10, dir: "LONG" };
  if (priceDown && oiFalling && cvdPos)    return { tag: "Capitulation Flush",  pts: 10, dir: "LONG" };
  if (priceUp  && oiFalling)               return { tag: "Weak Short Cover",    pts:  2, dir: "LONG" };
  if (priceDown && oiFalling && cvdNeg)    return { tag: "Bear Continuation",   pts:  8, dir: "SHORT" };
  if (priceUp  && oiRising && cvdNeg)      return { tag: "Bull Trap Risk",      pts: -2, dir: "SHORT" };
  return { tag: "Neutral OI", pts: 0, dir: null };
}

// ─── Liquidity Sweep Detector ─────────────────────────────────────────────────

function detectLiquiditySweep(data) {
  const klines = data.klines4h;
  const atr = data.atr4h;
  if (!klines || klines.length < 10 || !atr) return { pts: 0, dir: null, tag: "No data" };

  const last = klines[klines.length - 1];
  const swingHighs = data.swingHighs4h ?? [];
  const swingLows = data.swingLows4h ?? [];

  // Bullish sweep: wicked below swing low, closed above it
  const bullSweep = swingLows.slice(-4).find((sl) =>
    last.low < sl.price && last.close > sl.price && (sl.price - last.low) > atr * 0.25
  );
  if (bullSweep) {
    return { pts: 12, dir: "LONG", tag: `Swept $${bullSweep.price.toFixed(4)} swing low`, level: bullSweep.price };
  }

  // Bearish sweep: wicked above swing high, closed below it
  const bearSweep = swingHighs.slice(-4).find((sh) =>
    last.high > sh.price && last.close < sh.price && (last.high - sh.price) > atr * 0.25
  );
  if (bearSweep) {
    return { pts: 12, dir: "SHORT", tag: `Swept $${bearSweep.price.toFixed(4)} swing high`, level: bearSweep.price };
  }

  // Near key level + elevated volume
  const rvol = data.rvol1h ?? 1;
  const nearAnyLevel = [...swingHighs.slice(-3), ...swingLows.slice(-3)].some(
    (l) => Math.abs(last.close - l.price) / last.close < 0.008
  );
  if (rvol >= 1.4 && nearAnyLevel) return { pts: 4, dir: null, tag: "Near key level, elevated volume" };

  return { pts: 0, dir: null, tag: "No sweep" };
}

// ─── Gate 1: Order Flow (45 pts) ─────────────────────────────────────────────

function scoreOrderFlow(data, fundingStats) {
  let score = 0;
  const details = {};

  const cvdBias = data.cvdBias ?? 0;
  const oiDeltaPct = data.oiDeltaPct ?? 0;
  const price = data.price;
  const prevPrice = data.klines4h?.[data.klines4h.length - 5]?.close ?? price;
  const priceDeltaPct = prevPrice > 0 ? ((price - prevPrice) / prevPrice) * 100 : 0;
  const zScore = fundingStats.zScore;

  // 1a. OI–Price–CVD Quadrant (14 pts max)
  const quadrant = resolveOIQuadrant(priceDeltaPct, oiDeltaPct, cvdBias, zScore);
  score += quadrant.pts;
  details.oiQuadrant = quadrant.tag;
  details.oiPts = quadrant.pts;
  details.oiDeltaPct = oiDeltaPct.toFixed(2);
  details.priceDeltaPct = priceDeltaPct.toFixed(2);
  details.quadrantDir = quadrant.dir;

  // 1b. CVD Divergence (10 pts)
  if (Math.abs(cvdBias) >= 0.25) {
    const cvdPts = Math.min(10, Math.round(Math.abs(cvdBias) * 12));
    score += cvdPts;
    details.cvdBias = cvdBias.toFixed(3);
    details.cvdPts = cvdPts;
    details.cvdSignal = cvdBias > 0 ? "Spot Absorption" : "Spot Distribution";
  } else {
    details.cvdBias = cvdBias.toFixed(3);
    details.cvdPts = 0;
    details.cvdSignal = "CVD neutral";
  }

  // 1c. Funding Z-score (11 pts)
  const fPts = scoreFundingZ(fundingStats, details);
  score += fPts;

  // 1d. Liquidity Sweep & Reclaim (12 pts)
  const sweep = detectLiquiditySweep(data);
  score += sweep.pts;
  details.sweepTag = sweep.tag;
  details.sweepPts = sweep.pts;
  details.sweepDir = sweep.dir;
  details.sweepLevel = sweep.level;

  // 1e. Spot-Perp Basis (3 pts, penalty if overheated)
  const basisPct = data.basisPct ?? 0;
  if (Math.abs(basisPct) < 0.1) { score += 3; details.basisTag = "Healthy basis"; }
  else if (Math.abs(basisPct) > 0.5) { score -= 3; details.basisTag = "Overheated basis"; }
  else { details.basisTag = "Neutral basis"; }
  details.basisPct = basisPct.toFixed(4);

  const capped = Math.max(0, Math.min(GATE_MAX.orderFlow, score));
  return { score: capped, details, pass: capped >= 18 };
}

function scoreFundingZ(stats, details) {
  details.fundingApr = stats.apr.toFixed(2) + "% APR";
  details.fundingZ = stats.zScore.toFixed(2) + "σ";
  details.fundingCurrent = (stats.current * 100).toFixed(4) + "%";

  const z = stats.zScore;
  if (z <= -2.5) { details.fundingTag = "Extreme negative Z — strong squeeze fuel"; return 11; }
  if (z <= -2.0) { details.fundingTag = "Very negative Z — squeeze candidate";       return  9; }
  if (z <= -1.5) { details.fundingTag = "Negative Z — mild squeeze";                 return  6; }
  if (z >= 2.5)  { details.fundingTag = "Extreme positive Z — fade short fuel";      return  9; }
  if (z >= 2.0)  { details.fundingTag = "Very positive Z — short candidate";         return  7; }
  if (z >= 1.5)  { details.fundingTag = "Elevated positive Z — caution longs";       return  3; }
  details.fundingTag = "Funding Z neutral";
  return 0;
}

// ─── Gate 2: HTF Structure & Technicals (30 pts) ─────────────────────────────

function scoreStructure(data) {
  let score = 0;
  const details = {};

  const price = data.price;
  const ema20 = data.ema20_1d;
  const ema50 = data.ema50_1d;
  const vwap = data.vwap4h;
  const rsi4h = data.rsi4h;
  const rsi1d = data.rsi1d;
  const rvol = data.rvol1h;
  const atr = data.atr4h;

  // 2a. EMA alignment (10 pts — +2 from reallocation)
  if (price > ema20 && ema20 > ema50) {
    score += 10; details.emaAlign = "Bullish stack (price > EMA20 > EMA50)"; details.emaPts = 10;
  } else if (price < ema20 && ema20 < ema50) {
    score += 10; details.emaAlign = "Bearish stack (price < EMA20 < EMA50)"; details.emaPts = 10;
  } else if (Math.abs(price - ema20) / price < 0.006) {
    score += 5; details.emaAlign = "EMA20 retest zone"; details.emaPts = 5;
  } else if (price > ema50 || price < ema50) {
    score += 3; details.emaAlign = "EMA50 side only"; details.emaPts = 3;
  } else {
    details.emaAlign = "No EMA alignment"; details.emaPts = 0;
  }

  // 2b. VWAP position (7 pts — +2 from reallocation)
  if (vwap && atr) {
    const dist = Math.abs(price - vwap);
    if (dist < atr * 0.1)       { score += 7; details.vwapTag = "At VWAP confluence"; }
    else if (dist < atr * 0.4)  { score += 5; details.vwapTag = "Near VWAP"; }
    else if (dist < atr * 0.8)  { score += 2; details.vwapTag = "Within VWAP range"; }
    else                         { details.vwapTag = "Far from VWAP"; }
  }

  // 2c. RSI momentum (8 pts — +1 from reallocation)
  score += scoreRSI(rsi4h, rsi1d, details);

  // 2d. RVOL confirmation (5 pts)
  if (rvol !== null) {
    details.rvol = rvol.toFixed(2);
    if (rvol >= 2.5)      { score += 5; details.rvolPts = 5; }
    else if (rvol >= 1.8) { score += 4; details.rvolPts = 4; }
    else if (rvol >= 1.3) { score += 2; details.rvolPts = 2; }
    else                  { details.rvolPts = 0; }
  }

  details.price = price;
  details.ema20 = ema20?.toFixed(4);
  details.ema50 = ema50?.toFixed(4);
  details.vwap = vwap?.toFixed(4);
  details.rsi4h = rsi4h?.toFixed(1);
  details.rsi1d = rsi1d?.toFixed(1);

  const capped = Math.max(0, Math.min(GATE_MAX.structure, score));
  return { score: capped, details, pass: capped >= 12 };
}

function scoreRSI(rsi4h, rsi1d, details) {
  if (rsi4h === null) return 0;
  if (rsi4h < 30)  { details.rsiTag = "4H deep oversold"; return rsi1d !== null && rsi1d < 35 ? 8 : 6; }
  if (rsi4h < 38)  { details.rsiTag = "4H oversold";      return rsi1d !== null && rsi1d < 42 ? 7 : 5; }
  if (rsi4h > 70)  { details.rsiTag = "4H deep overbought"; return rsi1d !== null && rsi1d > 65 ? 8 : 6; }
  if (rsi4h > 62)  { details.rsiTag = "4H overbought";    return rsi1d !== null && rsi1d > 58 ? 7 : 5; }
  if (rsi4h >= 42 && rsi4h <= 55) { details.rsiTag = "RSI neutral zone"; return 2; }
  details.rsiTag = "RSI mid-range"; return 0;
}

// ─── Gate 3: Macro Regime (15 pts) ───────────────────────────────────────────

function scoreMacro(data, btcData, macroBlock) {
  let score = 15;
  const details = {};

  // Hard block from macro calendar
  if (macroBlock?.blocked) {
    details.macroTag = `Blocked: ${macroBlock.reason}`;
    return { score: 0, details, pass: false, blocked: true };
  }
  details.macroStatus = macroBlock?.status ?? "Clean";

  if (!btcData || data.ticker === "BTC") {
    details.macroTag = "BTC — regime self-referential";
    return { score: 15, details, pass: true };
  }

  const btcRsi4h = btcData.rsi4h ?? 50;
  const btcPrice = btcData.price;
  const btcEma20 = btcData.ema20_1d;
  const btcEma50 = btcData.ema50_1d;

  if (btcPrice < btcEma20 && btcPrice < btcEma50 && btcRsi4h < 38) {
    score -= 12; details.btcTag = "BTC collapsing — severe penalty";
  } else if (btcPrice < btcEma50 && btcRsi4h < 44) {
    score -= 7;  details.btcTag = "BTC weak — moderate penalty";
  } else if (btcPrice < btcEma20 && btcRsi4h < 50) {
    score -= 3;  details.btcTag = "BTC mixed — minor penalty";
  } else if (btcPrice > btcEma20 && btcRsi4h > 50) {
    details.btcTag = "BTC constructive — no penalty";
  } else {
    score -= 2;  details.btcTag = "BTC neutral";
  }

  details.btcRsi = btcRsi4h?.toFixed(1);
  const capped = Math.max(0, score);
  return { score: capped, details, pass: capped >= 8 };
}

// ─── Gate 4: Risk/Reward (10 pts — pass/fail + quality bonus) ────────────────

function scoreRiskReward(data, direction) {
  const details = {};
  const price = data.price;
  const atr = data.atr4h;
  if (!atr || !price) return { score: 0, details, pass: false, levels: null };

  const swingHighs = data.swingHighs4h ?? [];
  const swingLows = data.swingLows4h ?? [];

  let entry, stop, tp1, tp2, rr;
  const ATR_STOP_CAP = 2.5; // max 2.5x ATR stop width

  if (direction === "LONG") {
    const nearLow = swingLows.slice(-4).find((sl) => sl.price < price);
    const rawStop = nearLow ? nearLow.price - atr * 0.3 : price - atr * 1.2;
    stop = Math.max(rawStop, price - atr * ATR_STOP_CAP); // cap stop width
    entry = price;
    const nearHigh = swingHighs.slice(-4).reverse().find((h) => h.price > price);
    tp1 = nearHigh ? nearHigh.price : price + atr * 2.5;
    tp2 = tp1 + (tp1 - entry) * 0.6;
    rr = entry > stop ? (tp1 - entry) / (entry - stop) : 0;
  } else {
    const nearHigh = swingHighs.slice(-4).find((sh) => sh.price > price);
    const rawStop = nearHigh ? nearHigh.price + atr * 0.3 : price + atr * 1.2;
    stop = Math.min(rawStop, price + atr * ATR_STOP_CAP);
    entry = price;
    const nearLow = swingLows.slice(-4).reverse().find((l) => l.price < price);
    tp1 = nearLow ? nearLow.price : price - atr * 2.5;
    tp2 = tp1 - (entry - tp1) * 0.6;
    rr = stop > entry ? (entry - tp1) / (stop - entry) : 0;
  }

  details.entry = entry;
  details.stop = stop;
  details.tp1 = tp1;
  details.tp2 = tp2;
  details.rr = rr?.toFixed(2);
  details.stopWidthAtr = atr > 0 ? (Math.abs(entry - stop) / atr).toFixed(2) : "n/a";

  if (!rr || rr < 2.0) {
    details.rrTag = `${rr?.toFixed(2) ?? "n/a"}R — below 2.0R minimum`;
    return { score: 0, details, pass: false, levels: null };
  }

  // R:R quality scoring
  let pts = 0;
  if (rr >= 4.0)      pts = 10;
  else if (rr >= 3.0) pts = 8;
  else if (rr >= 2.5) pts = 6;
  else                pts = 4;

  details.rrTag = `${rr.toFixed(2)}R — valid`;

  return { score: pts, details, pass: true, levels: { entry, stop, tp1, tp2, rr } };
}

// ─── Direction Inference ──────────────────────────────────────────────────────

function inferDirection(data, fundingStats) {
  const cvdBias = data.cvdBias ?? 0;
  const klines = data.klines4h ?? [];
  const swingHighs = data.swingHighs4h ?? [];
  const swingLows = data.swingLows4h ?? [];
  const zScore = fundingStats?.zScore ?? 0;

  if (!klines.length) return "LONG";
  const last = klines[klines.length - 1];

  // Sweep signals are highest confidence
  const bullSweep = swingLows.slice(-4).find((sl) => last.low < sl.price && last.close > sl.price);
  const bearSweep = swingHighs.slice(-4).find((sh) => last.high > sh.price && last.close < sh.price);
  if (bullSweep && cvdBias >= -0.1) return "LONG";
  if (bearSweep && cvdBias <= 0.1)  return "SHORT";

  // Extreme funding Z-score
  if (zScore <= -2.0) return "LONG";
  if (zScore >= 2.0)  return "SHORT";

  // EMA trend
  const price = data.price;
  const ema20 = data.ema20_1d;
  const ema50 = data.ema50_1d;
  if (price > ema20 && ema20 > ema50) return "LONG";
  if (price < ema20 && ema20 < ema50) return "SHORT";

  // RSI extreme
  const rsi = data.rsi4h ?? 50;
  if (rsi < 38) return "LONG";
  if (rsi > 62) return "SHORT";

  // CVD tiebreaker
  if (cvdBias > 0.2) return "LONG";
  if (cvdBias < -0.2) return "SHORT";

  return "LONG";
}

// ─── Playbook Scoring ─────────────────────────────────────────────────────────

/**
 * Playbook A — Trend Pullback
 * Best when: daily EMA stack aligned, price pulling back to VWAP/EMA20,
 * OI reset, CVD rising, sweep of minor swing.
 */
function scorePlaybookA(gate1, gate2, gate3, gate4) {
  let bonus = 0;
  const g1d = gate1.details;
  const g2d = gate2.details;

  // Requires trend alignment
  if (!g2d.emaAlign?.includes("stack")) return null;

  // EMA pullback + VWAP confluence = bonus
  if (g2d.emaAlign?.includes("stack") && g2d.vwapTag?.includes("VWAP")) bonus += 5;

  // OI reset (falling while price retests support) + CVD rising
  const oiReset = parseFloat(g1d.oiDeltaPct ?? 0) < 0;
  const cvdRising = (g1d.cvdBias ?? 0) > 0.2;
  if (oiReset && cvdRising) bonus += 5;

  const base = gate1.score + gate2.score + gate3.score + gate4.score;
  return { playbook: "A", label: "Trend Pullback", score: Math.min(100, base + bonus), bonus };
}

/**
 * Playbook B — Crowded Positioning Squeeze
 * Best when: funding Z extreme, OI rising into sweep, RVOL spike on reclaim.
 */
function scorePlaybookB(gate1, gate2, gate3, gate4, fundingStats) {
  let bonus = 0;
  const g1d = gate1.details;

  // Requires extreme funding Z
  const z = fundingStats.zScore;
  if (Math.abs(z) < 1.5) return null;

  // Sweep + extreme Z = strong bonus
  if (g1d.sweepPts >= 8 && Math.abs(z) >= 2.0) bonus += 8;
  else if (g1d.sweepPts >= 4 && Math.abs(z) >= 1.5) bonus += 4;

  // OI rising into sweep (trapped traders)
  const oiRising = parseFloat(g1d.oiDeltaPct ?? 0) > 2;
  const rvol = parseFloat(gate2.details.rvol ?? 0);
  if (oiRising && rvol >= 1.4) bonus += 5;

  const base = gate1.score + gate2.score + gate3.score + gate4.score;
  return { playbook: "B", label: "Squeeze Setup", score: Math.min(100, base + bonus), bonus };
}

/**
 * Playbook C — Liquidation Flush Reversal
 * Best when: OI drops >= 4% (flush), RVOL >= 2x, CVD absorbs, reclaims level.
 */
function scorePlaybookC(gate1, gate2, gate3, gate4, data) {
  let bonus = 0;
  const g1d = gate1.details;

  const oiDelta = parseFloat(g1d.oiDeltaPct ?? 0);
  const rvol = parseFloat(gate2.details.rvol ?? 0);
  const cvdBias = data.cvdBias ?? 0;

  // OI flush >= 4% is the trigger condition
  if (oiDelta > -4) return null;

  // Deep OI flush + high RVOL = flush reversal signal
  if (oiDelta <= -6 && rvol >= 2.0) bonus += 10;
  else if (oiDelta <= -4 && rvol >= 1.8) bonus += 6;

  // CVD absorption (spot buying into the dump) = strong confirmation
  if (cvdBias > 0.3 && oiDelta <= -4) bonus += 6;

  // Requires structural reclaim
  if (g1d.sweepPts < 4) return null;

  const base = gate1.score + gate2.score + gate3.score + gate4.score;
  return { playbook: "C", label: "Flush Reversal", score: Math.min(100, base + bonus), bonus };
}

// ─── Order Flow Tag ───────────────────────────────────────────────────────────

function resolveOrderFlowTag(g1d, direction) {
  if (g1d.oiQuadrant === "Short-Squeeze Fuel")  return "Short-Squeeze Fuel";
  if (g1d.oiQuadrant === "Flush Absorption")    return "Flush Absorption";
  if (g1d.oiQuadrant === "Capitulation Flush")  return "Capitulation Flush";
  if (g1d.oiQuadrant === "Crowded Long")        return "Crowded Long Fade";
  if (g1d.sweepTag?.includes("swing low"))      return "Liquidity Sweep Long";
  if (g1d.sweepTag?.includes("swing high"))     return "Liquidity Sweep Short";
  if (g1d.cvdSignal === "Spot Absorption")      return "Spot Absorption";
  if (g1d.cvdSignal === "Spot Distribution")    return "Spot Distribution";
  if (g1d.oiQuadrant === "Fresh Long Buildup")  return "Fresh Long Positioning";
  return direction === "LONG" ? "Trend Continuation" : "Trend Short";
}

// ─── Thesis Builder ───────────────────────────────────────────────────────────

function buildThesis(direction, g1d, g2d, g3d, g4d, playbookLabel) {
  const parts1 = [g1d.sweepTag, g1d.oiQuadrant, g1d.fundingTag]
    .filter((s) => s && s !== "No sweep" && s !== "Neutral OI" && s !== "Funding Z neutral");
  const parts2 = [
    g2d.rsiTag,
    g2d.emaAlign,
    g3d.btcTag,
    g4d.rr ? `${g4d.rr}R` : null,
    playbookLabel ? `[${playbookLabel}]` : null,
  ].filter(Boolean);

  return [
    parts1.slice(0, 3).join(" · ") || `${direction} momentum building`,
    parts2.slice(0, 4).join(" · ") || "Swing setup targeting next structural level",
  ];
}

// ─── Master Scorer ────────────────────────────────────────────────────────────

function scoreSignal(data, btcData, macroBlock) {
  const fundingStats = computeFundingStats(data.fundingHist ?? [], data.ticker);
  const direction = inferDirection(data, fundingStats);

  const gate1 = scoreOrderFlow(data, fundingStats);
  const gate2 = scoreStructure(data);
  const gate3 = scoreMacro(data, btcData, macroBlock);
  const gate4 = scoreRiskReward(data, direction);

  // Evaluate all 3 playbooks — pick the highest qualifying one
  const playbookResults = [
    scorePlaybookA(gate1, gate2, gate3, gate4),
    scorePlaybookB(gate1, gate2, gate3, gate4, fundingStats),
    scorePlaybookC(gate1, gate2, gate3, gate4, data),
  ].filter(Boolean).sort((a, b) => b.score - a.score);

  // Best playbook score, or fall back to raw total
  const rawTotal = gate1.score + gate2.score + gate3.score + gate4.score;
  const bestPlaybook = playbookResults[0] ?? null;
  const finalScore = bestPlaybook ? bestPlaybook.score : Math.min(100, rawTotal);

  const gatesPassing = [gate1, gate2, gate3, gate4].filter((g) => g.pass).length;
  const orderFlowTag = resolveOrderFlowTag(gate1.details, direction);
  const thesis = buildThesis(direction, gate1.details, gate2.details, gate3.details, gate4.details, bestPlaybook?.label);

  return {
    ticker: data.ticker,
    direction,
    score: Math.min(100, finalScore),
    rawScore: rawTotal,
    gatesPassing,
    playbook: bestPlaybook,
    allPlaybooks: playbookResults,
    gates: { orderFlow: gate1, structure: gate2, macro: gate3, risk: gate4 },
    levels: gate4.levels,
    orderFlowTag,
    thesis,
    fundingStats,
    metrics: {
      fundingRate: data.fundingRate,
      fundingApr: fundingStats.apr,
      fundingZ: fundingStats.zScore,
      oiDeltaPct: data.oiDeltaPct,
      cvdBias: data.cvdBias,
      rvol: data.rvol1h,
      basisPct: data.basisPct,
      rsi4h: data.rsi4h,
    },
  };
}

module.exports = {
  scoreSignal,
  scoreOrderFlow,
  scoreStructure,
  scoreMacro,
  scoreRiskReward,
  inferDirection,
  computeFundingStats,
  GATE_MAX,
};
