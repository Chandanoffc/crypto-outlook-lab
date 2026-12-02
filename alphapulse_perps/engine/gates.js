"use strict";

// ─── 5-Gate Scoring Engine ────────────────────────────────────────────────────
// Max 100 pts: Gate1=35, Gate2=25, Gate3=15, Gate4=15, Gate5(anti-spam)=10
// A signal is emitted only when score >= 80 AND at least 4 gates pass.

const GATE_MAX = { orderFlow: 35, structure: 25, macro: 15, risk: 15, antispam: 10 };

// ─── Gate 1: Order Flow & Derivatives Positioning (35 pts) ───────────────────

function scoreOrderFlow(data) {
  let score = 0;
  const details = {};

  // 1a. CVD Divergence (8 pts)
  const cvdBias = data.cvdBias ?? 0;
  if (Math.abs(cvdBias) >= 0.3) {
    const cvdPts = Math.min(8, Math.round(Math.abs(cvdBias) * 10));
    score += cvdPts;
    details.cvdBias = cvdBias.toFixed(3);
    details.cvdPts = cvdPts;
    details.cvdSignal = cvdBias > 0 ? "Spot Absorption" : "Spot Distribution";
  }

  // 1b. OI + Price Quadrant (10 pts)
  const oiDeltaPct = data.oiDeltaPct ?? 0;
  const price = data.price;
  const prevPrice = data.klines4h?.[data.klines4h.length - 5]?.close ?? price;
  const priceDeltaPct = prevPrice > 0 ? ((price - prevPrice) / prevPrice) * 100 : 0;

  const fundingRate = data.fundingRate ?? 0;
  const oiRising = oiDeltaPct > 2;
  const oiFalling = oiDeltaPct < -2;
  const priceUp = priceDeltaPct > 1;
  const priceDown = priceDeltaPct < -1;

  if (priceUp && oiRising && fundingRate < 0.03) {
    // Fresh positioning — bullish conviction
    score += 8;
    details.oiQuadrant = "Fresh Long Buildup";
    details.oiPts = 8;
  } else if (priceDown && oiRising && fundingRate < -0.005) {
    // Short-squeeze fuel
    score += 10;
    details.oiQuadrant = "Short-Squeeze Fuel";
    details.oiPts = 10;
  } else if (priceUp && oiRising && fundingRate >= 0.03) {
    // Late-stage crowded long — penalize
    score -= 5;
    details.oiQuadrant = "Crowded Long Flush Risk";
    details.oiPts = -5;
  } else if (priceDown && oiFalling) {
    // Short covering / deleveraging
    score += 4;
    details.oiQuadrant = "Short Covering";
    details.oiPts = 4;
  } else {
    details.oiQuadrant = "Neutral";
    details.oiPts = 0;
  }

  details.oiDeltaPct = oiDeltaPct.toFixed(2);
  details.priceDeltaPct = priceDeltaPct.toFixed(2);

  // 1c. Funding Rate Extremes (7 pts)
  const fundingPts = scoreFunding(fundingRate, details);
  score += fundingPts;

  // 1d. Liquidity Sweep & Reclaim (7 pts)
  const sweepResult = detectLiquiditySweep(data, details);
  score += sweepResult.pts;

  // 1e. Spot-Perp Basis (3 pts)
  const basisPct = data.basisPct ?? 0;
  if (Math.abs(basisPct) < 0.1) {
    score += 3;
    details.basisPts = 3;
    details.basisTag = "Healthy basis";
  } else if (Math.abs(basisPct) > 0.5) {
    score -= 2;
    details.basisPts = -2;
    details.basisTag = "Overheated perp premium";
  } else {
    details.basisPts = 0;
    details.basisTag = "Neutral basis";
  }
  details.basisPct = basisPct.toFixed(3);

  return { score: Math.max(0, Math.min(GATE_MAX.orderFlow, score)), details, pass: score >= 15 };
}

function scoreFunding(fundingRate, details) {
  details.fundingRate = (fundingRate * 100).toFixed(4) + "%";
  if (fundingRate <= -0.01) {
    details.fundingTag = "Extreme negative — squeeze long setup";
    return 7;
  }
  if (fundingRate >= 0.03) {
    details.fundingTag = "Extreme positive — fade short setup";
    return 5;
  }
  if (fundingRate >= 0.01 && fundingRate < 0.03) {
    details.fundingTag = "Elevated positive — caution";
    return 2;
  }
  details.fundingTag = "Neutral funding";
  return 0;
}

function detectLiquiditySweep(data, details) {
  const klines = data.klines4h;
  const atr = data.atr4h;
  if (!klines || klines.length < 10 || !atr) return { pts: 0 };

  const last = klines[klines.length - 1];
  const prev3 = klines.slice(-6, -1);
  const swingHighs = data.swingHighs4h ?? [];
  const swingLows = data.swingLows4h ?? [];

  // Check if last candle swept a swing low and reclaimed (bullish sweep)
  const recentLow = swingLows.slice(-3).find((sl) => {
    const wick = sl.price;
    return last.low < wick && last.close > wick && (wick - last.low) > atr * 0.3;
  });

  if (recentLow) {
    details.sweepTag = `Bullish sweep of ${recentLow.price.toFixed(4)}`;
    details.sweepPts = 7;
    return { pts: 7, level: recentLow.price, direction: "LONG" };
  }

  // Check bearish sweep of swing high
  const recentHigh = swingHighs.slice(-3).find((sh) => {
    const wick = sh.price;
    return last.high > wick && last.close < wick && (last.high - wick) > atr * 0.3;
  });

  if (recentHigh) {
    details.sweepTag = `Bearish sweep of ${recentHigh.price.toFixed(4)}`;
    details.sweepPts = 7;
    return { pts: 7, level: recentHigh.price, direction: "SHORT" };
  }

  // Partial credit if price near key level with elevated volume
  const rvol = data.rvol1h ?? 1;
  if (rvol >= 1.5) {
    details.sweepTag = "Elevated volume near key level";
    details.sweepPts = 2;
    return { pts: 2 };
  }

  details.sweepTag = "No sweep detected";
  details.sweepPts = 0;
  return { pts: 0 };
}

// ─── Gate 2: HTF Market Structure & Technicals (25 pts) ──────────────────────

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

  // 2a. EMA alignment (8 pts)
  if (price > ema20 && ema20 > ema50) {
    score += 8;
    details.emaAlign = "Bullish stack (price > EMA20 > EMA50)";
    details.emaPts = 8;
  } else if (price < ema20 && ema20 < ema50) {
    score += 8;
    details.emaAlign = "Bearish stack (price < EMA20 < EMA50)";
    details.emaPts = 8;
  } else if (Math.abs(price - ema20) / price < 0.005) {
    score += 4;
    details.emaAlign = "EMA20 retest";
    details.emaPts = 4;
  } else {
    details.emaAlign = "No clear EMA alignment";
    details.emaPts = 0;
  }

  // 2b. VWAP position (5 pts)
  if (vwap && atr) {
    if (price > vwap && price - vwap < atr * 0.5) {
      score += 5;
      details.vwapTag = "Above VWAP — healthy distance";
    } else if (price < vwap && vwap - price < atr * 0.5) {
      score += 5;
      details.vwapTag = "Below VWAP — healthy distance";
    } else if (Math.abs(price - vwap) < atr * 0.15) {
      score += 3;
      details.vwapTag = "At VWAP confluence";
    } else {
      details.vwapTag = "Far from VWAP";
    }
  }

  // 2c. RSI momentum (7 pts)
  const rsiPts = scoreRSI(rsi4h, rsi1d, details);
  score += rsiPts;

  // 2d. RVOL confirmation (5 pts)
  if (rvol !== null) {
    details.rvol = rvol.toFixed(2);
    if (rvol >= 2.0) { score += 5; details.rvolPts = 5; }
    else if (rvol >= 1.3) { score += 3; details.rvolPts = 3; }
    else { details.rvolPts = 0; }
  }

  details.price = price;
  details.ema20 = ema20?.toFixed(4);
  details.ema50 = ema50?.toFixed(4);
  details.vwap = vwap?.toFixed(4);

  return { score: Math.max(0, Math.min(GATE_MAX.structure, score)), details, pass: score >= 10 };
}

function scoreRSI(rsi4h, rsi1d, details) {
  details.rsi4h = rsi4h?.toFixed(1);
  details.rsi1d = rsi1d?.toFixed(1);

  if (rsi4h === null) return 0;

  // Oversold long setup
  if (rsi4h < 35) {
    if (rsi1d !== null && rsi1d < 40) { details.rsiTag = "4H+1D oversold"; return 7; }
    details.rsiTag = "4H oversold"; return 5;
  }

  // Overbought short setup
  if (rsi4h > 65) {
    if (rsi1d !== null && rsi1d > 60) { details.rsiTag = "4H+1D overbought"; return 7; }
    details.rsiTag = "4H overbought"; return 5;
  }

  // Bullish divergence: price lower low, RSI higher low (simplistic proxy)
  if (rsi4h >= 40 && rsi4h <= 55) { details.rsiTag = "RSI neutral"; return 2; }

  details.rsiTag = "RSI mid-range"; return 0;
}

// ─── Gate 3: Macro & Catalyst Regime (15 pts) ─────────────────────────────────

function scoreMacro(data, btcData) {
  let score = 15; // start full, subtract for bad conditions
  const details = {};

  if (!btcData || data.ticker === "BTC") {
    details.macroTag = "BTC — regime self-referential, full credit";
    return { score: 15, details, pass: true };
  }

  const btcRsi4h = btcData.rsi4h ?? 50;
  const btcPrice = btcData.price;
  const btcEma20 = btcData.ema20_1d;
  const btcEma50 = btcData.ema50_1d;

  // BTC breakdown penalty
  if (btcPrice < btcEma20 && btcPrice < btcEma50 && btcRsi4h < 40) {
    score -= 10;
    details.btcTag = "BTC breaking down — heavy penalty";
  } else if (btcPrice < btcEma50 && btcRsi4h < 45) {
    score -= 5;
    details.btcTag = "BTC weak — moderate penalty";
  } else if (btcPrice > btcEma20 && btcRsi4h > 50) {
    details.btcTag = "BTC constructive — no penalty";
  } else {
    score -= 2;
    details.btcTag = "BTC mixed — minor penalty";
  }

  details.btcRsi = btcRsi4h?.toFixed(1);
  details.macroScore = score;

  return { score: Math.max(0, score), details, pass: score >= 8 };
}

// ─── Gate 4: Risk/Reward & Execution Math (15 pts) ───────────────────────────

function scoreRiskReward(data, direction) {
  const details = {};
  const price = data.price;
  const atr = data.atr4h;
  if (!atr || !price) return { score: 0, details, pass: false, levels: null };

  const klines = data.klines4h;
  const swingHighs = data.swingHighs4h ?? [];
  const swingLows = data.swingLows4h ?? [];

  let entry, stop, tp1, tp2, rr;

  if (direction === "LONG") {
    const nearLow = swingLows.slice(-3)[0];
    stop = nearLow ? Math.min(nearLow.price, price) - atr * 0.5 : price - atr * 1.5;
    entry = price;
    const nearHigh = swingHighs.slice(-3).reverse().find((h) => h.price > price);
    tp1 = nearHigh ? nearHigh.price : price + atr * 2.5;
    tp2 = tp1 + (tp1 - entry) * 0.5;
    rr = (tp1 - entry) / (entry - stop);
  } else {
    const nearHigh = swingHighs.slice(-3)[0];
    stop = nearHigh ? Math.max(nearHigh.price, price) + atr * 0.5 : price + atr * 1.5;
    entry = price;
    const nearLow = swingLows.slice(-3).reverse().find((l) => l.price < price);
    tp1 = nearLow ? nearLow.price : price - atr * 2.5;
    tp2 = tp1 - (entry - tp1) * 0.5;
    rr = (entry - tp1) / (stop - entry);
  }

  details.entry = entry;
  details.stop = stop;
  details.tp1 = tp1;
  details.tp2 = tp2;
  details.rr = rr?.toFixed(2);

  if (!rr || rr < 2.0) {
    details.rrTag = `RR ${rr?.toFixed(2) ?? "n/a"} — below 2.0R minimum`;
    return { score: 0, details, pass: false, levels: null };
  }

  let pts = 0;
  if (rr >= 4.0) pts = 15;
  else if (rr >= 3.0) pts = 12;
  else if (rr >= 2.5) pts = 9;
  else pts = 6; // 2.0–2.49R

  details.rrTag = `${rr.toFixed(2)}R — valid setup`;

  return {
    score: pts,
    details,
    pass: true,
    levels: { entry, stop, tp1, tp2, rr },
  };
}

// ─── Determine Trade Direction ────────────────────────────────────────────────

function inferDirection(data) {
  // Use sweep result + CVD + funding to infer direction
  const cvdBias = data.cvdBias ?? 0;
  const fundingRate = data.fundingRate ?? 0;
  const klines = data.klines4h ?? [];
  const atr = data.atr4h ?? 0;

  if (!klines.length) return "LONG";

  const last = klines[klines.length - 1];
  const swingHighs = data.swingHighs4h ?? [];
  const swingLows = data.swingLows4h ?? [];

  // Sweep of swing low + positive CVD bias → LONG
  const recentLow = swingLows.slice(-3).find((sl) =>
    last.low < sl.price && last.close > sl.price
  );
  const recentHigh = swingHighs.slice(-3).find((sh) =>
    last.high > sh.price && last.close < sh.price
  );

  if (recentLow && cvdBias >= 0) return "LONG";
  if (recentHigh && cvdBias <= 0) return "SHORT";

  // Extreme negative funding → squeeze long
  if (fundingRate <= -0.01) return "LONG";
  // Extreme positive funding → fade short
  if (fundingRate >= 0.03) return "SHORT";

  // EMA alignment
  const price = data.price;
  const ema20 = data.ema20_1d;
  const ema50 = data.ema50_1d;
  if (price > ema20 && ema20 > ema50) return "LONG";
  if (price < ema20 && ema20 < ema50) return "SHORT";

  // RSI
  if ((data.rsi4h ?? 50) < 35) return "LONG";
  if ((data.rsi4h ?? 50) > 65) return "SHORT";

  return "LONG";
}

// ─── Order Flow Tag ───────────────────────────────────────────────────────────

function resolveOrderFlowTag(gate1Details, direction) {
  if (gate1Details.oiQuadrant === "Short-Squeeze Fuel") return "Short-Squeeze Fuel";
  if (gate1Details.oiQuadrant === "Crowded Long Flush Risk") return "Crowded Long Flush";
  if (gate1Details.cvdSignal === "Spot Absorption") return "Spot Absorption";
  if (gate1Details.cvdSignal === "Spot Distribution") return "Spot Distribution";
  if (gate1Details.oiQuadrant === "Fresh Long Buildup") return "Fresh Positioning";
  if (gate1Details.sweepTag?.includes("Bullish")) return "Liquidity Sweep Long";
  if (gate1Details.sweepTag?.includes("Bearish")) return "Liquidity Sweep Short";
  return direction === "LONG" ? "Trend Continuation Long" : "Trend Continuation Short";
}

// ─── Thesis Builder ───────────────────────────────────────────────────────────

function buildThesis(data, direction, gate1D, gate2D, gate3D, gate4D) {
  const lines = [];

  const oiTag = gate1D.oiQuadrant ?? "";
  const sweepTag = gate1D.sweepTag ?? "";
  const rsiVal = gate2D.rsi4h ? `RSI(4H) ${gate2D.rsi4h}` : "";
  const emaTag = gate2D.emaAlign ?? "";
  const fundingTag = gate1D.fundingTag ?? "";
  const btcTag = gate3D.btcTag ?? "";
  const rrVal = gate4D.rr ? `${gate4D.rr}R setup` : "";

  const line1Parts = [sweepTag, oiTag, fundingTag].filter((s) => s && s !== "No sweep detected" && s !== "Neutral");
  const line2Parts = [rsiVal, emaTag, btcTag, rrVal].filter(Boolean);

  lines.push(line1Parts.slice(0, 3).join(" · ") || `${direction} momentum building`);
  lines.push(line2Parts.slice(0, 3).join(" · ") || `Swing setup targeting next structural level`);

  return lines;
}

// ─── Master Scorer ────────────────────────────────────────────────────────────

function scoreSignal(data, btcData) {
  const direction = inferDirection(data);

  const gate1 = scoreOrderFlow(data);
  const gate2 = scoreStructure(data);
  const gate3 = scoreMacro(data, btcData);
  const gate4 = scoreRiskReward(data, direction);
  const gate5 = { score: 10, details: {}, pass: true }; // anti-spam handled in state store

  const rawTotal = gate1.score + gate2.score + gate3.score + gate4.score + gate5.score;
  const gatesPassing = [gate1, gate2, gate3, gate4, gate5].filter((g) => g.pass).length;

  const orderFlowTag = resolveOrderFlowTag(gate1.details, direction);
  const thesis = buildThesis(data, direction, gate1.details, gate2.details, gate3.details, gate4.details);

  return {
    ticker: data.ticker,
    direction,
    score: Math.min(100, rawTotal),
    gatesPassing,
    gates: {
      orderFlow: gate1,
      structure: gate2,
      macro: gate3,
      risk: gate4,
      antispam: gate5,
    },
    levels: gate4.levels,
    orderFlowTag,
    thesis,
    metrics: {
      fundingRate: data.fundingRate,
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
  GATE_MAX,
};
