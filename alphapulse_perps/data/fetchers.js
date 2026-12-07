"use strict";

// ─── Data Fetchers ────────────────────────────────────────────────────────────
// Pulls candles, OI, funding, volume/CVD from Binance Futures + Hyperliquid.
// All functions are pure async — no side effects, no caching here.

const BINANCE_FAPI = "https://fapi.binance.com";
const HYPERLIQUID_API = "https://api.hyperliquid.xyz/info";

// Map AlphaPulse tickers → exchange symbols
const BINANCE_SYMBOLS = {
  BTC:  "BTCUSDT",
  ETH:  "ETHUSDT",
  SOL:  "SOLUSDT",
  SUI:  "SUIUSDT",
  LINK: "LINKUSDT",
  AVAX: "AVAXUSDT",
  BNB:  "BNBUSDT",
  OP:   "OPUSDT",
  ARB:  "ARBUSDT",
  WIF:  "WIFUSDT",
  BONK: "1000BONKUSDT",
  TIA:  "TIAUSDT",
  SEI:  "SEIUSDT",
};

const HYPERLIQUID_SYMBOLS = {
  HYPE: "HYPE",
};

async function apiFetch(url, label) {
  const res = await fetch(url, {
    headers: { "User-Agent": "AlphaPulse/1.0" },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`${label} HTTP ${res.status}`);
  }
  return res.json();
}

// ─── Candles (OHLCV) ──────────────────────────────────────────────────────────

/**
 * Fetch klines from Binance Futures.
 * Returns array of { ts, open, high, low, close, volume } newest-last.
 */
async function fetchBinanceKlines(symbol, interval, limit = 100) {
  const url = `${BINANCE_FAPI}/fapi/v1/klines?symbol=${symbol}&interval=${interval}&limit=${limit}`;
  const raw = await apiFetch(url, `klines/${symbol}/${interval}`);
  return raw.map((k) => ({
    ts: k[0],
    open: parseFloat(k[1]),
    high: parseFloat(k[2]),
    low: parseFloat(k[3]),
    close: parseFloat(k[4]),
    volume: parseFloat(k[5]),
    quoteVolume: parseFloat(k[7]),
    takerBuyVolume: parseFloat(k[9]),
  }));
}

// ─── Open Interest ────────────────────────────────────────────────────────────

async function fetchBinanceOI(symbol) {
  const url = `${BINANCE_FAPI}/fapi/v1/openInterest?symbol=${symbol}`;
  const data = await apiFetch(url, `OI/${symbol}`);
  return parseFloat(data.openInterest);
}

async function fetchBinanceOIHistory(symbol, period = "4h", limit = 10) {
  const url = `${BINANCE_FAPI}/futures/data/openInterestHist?symbol=${symbol}&period=${period}&limit=${limit}`;
  const raw = await apiFetch(url, `OI-hist/${symbol}`);
  return raw.map((d) => ({
    ts: d.timestamp,
    oi: parseFloat(d.sumOpenInterest),
    oiValue: parseFloat(d.sumOpenInterestValue),
  }));
}

// ─── Funding Rate ─────────────────────────────────────────────────────────────

async function fetchBinanceFunding(symbol) {
  const url = `${BINANCE_FAPI}/fapi/v1/premiumIndex?symbol=${symbol}`;
  const data = await apiFetch(url, `funding/${symbol}`);
  return {
    fundingRate: parseFloat(data.lastFundingRate),
    nextFundingTime: data.nextFundingTime,
    markPrice: parseFloat(data.markPrice),
    indexPrice: parseFloat(data.indexPrice),
    basis: parseFloat(data.markPrice) - parseFloat(data.indexPrice),
  };
}

async function fetchBinanceFundingHistory(symbol, limit = 8) {
  const url = `${BINANCE_FAPI}/fapi/v1/fundingRate?symbol=${symbol}&limit=${limit}`;
  const raw = await apiFetch(url, `funding-hist/${symbol}`);
  return raw.map((d) => ({
    ts: d.fundingTime,
    rate: parseFloat(d.fundingRate),
  }));
}

// ─── Long/Short Ratio & Taker Volume ─────────────────────────────────────────

async function fetchBinanceLongShortRatio(symbol, period = "4h", limit = 10) {
  const url = `${BINANCE_FAPI}/futures/data/globalLongShortAccountRatio?symbol=${symbol}&period=${period}&limit=${limit}`;
  const raw = await apiFetch(url, `ls-ratio/${symbol}`);
  return raw.map((d) => ({
    ts: d.timestamp,
    longRatio: parseFloat(d.longAccount),
    shortRatio: parseFloat(d.shortAccount),
  }));
}

async function fetchBinanceTakerVolume(symbol, period = "4h", limit = 10) {
  const url = `${BINANCE_FAPI}/futures/data/takerlongshortRatio?symbol=${symbol}&period=${period}&limit=${limit}`;
  const raw = await apiFetch(url, `taker-vol/${symbol}`);
  return raw.map((d) => ({
    ts: d.timestamp,
    buyVol: parseFloat(d.buyVol),
    sellVol: parseFloat(d.sellVol),
    ratio: parseFloat(d.buySellRatio),
  }));
}

// ─── Spot Price (for basis calc) ──────────────────────────────────────────────

async function fetchBinanceSpotKlines(symbol, interval, limit = 100) {
  // symbol is like "BTCUSDT" — spot API
  const url = `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${limit}`;
  const raw = await apiFetch(url, `spot-klines/${symbol}`);
  return raw.map((k) => ({
    ts: k[0],
    open: parseFloat(k[1]),
    high: parseFloat(k[2]),
    low: parseFloat(k[3]),
    close: parseFloat(k[4]),
    volume: parseFloat(k[5]),
    quoteVolume: parseFloat(k[7]),
    takerBuyVolume: parseFloat(k[9]),
  }));
}

// ─── Hyperliquid (HYPE) ───────────────────────────────────────────────────────

async function fetchHyperliquidMeta(coin) {
  const res = await fetch(HYPERLIQUID_API, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "metaAndAssetCtxs" }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Hyperliquid meta HTTP ${res.status}`);
  const [meta, ctxs] = await res.json();
  const idx = meta.universe.findIndex((u) => u.name === coin);
  if (idx === -1) throw new Error(`${coin} not found in Hyperliquid universe`);
  const ctx = ctxs[idx];
  return {
    coin,
    markPx: parseFloat(ctx.markPx),
    oraclePx: parseFloat(ctx.oraclePx),
    fundingRate: parseFloat(ctx.funding),
    openInterest: parseFloat(ctx.openInterest),
    prevDayPx: parseFloat(ctx.prevDayPx),
  };
}

async function fetchHyperliquidKlines(coin, interval = "4h", limit = 100) {
  const intervalMap = { "1h": 60, "4h": 240, "1d": 1440 };
  const mins = intervalMap[interval] || 240;
  const endTime = Date.now();
  const startTime = endTime - mins * limit * 60 * 1000;
  const res = await fetch(HYPERLIQUID_API, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      type: "candleSnapshot",
      req: { coin, interval, startTime, endTime },
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Hyperliquid klines HTTP ${res.status}`);
  const raw = await res.json();
  return raw.map((k) => ({
    ts: k.t,
    open: parseFloat(k.o),
    high: parseFloat(k.h),
    low: parseFloat(k.l),
    close: parseFloat(k.c),
    volume: parseFloat(k.v),
  }));
}

// ─── CVD Computation ──────────────────────────────────────────────────────────

/**
 * Compute Cumulative Volume Delta from klines (using taker buy/sell split).
 * delta = takerBuyVolume - takerSellVolume
 * CVD = running sum of deltas, normalized to zero at first bar.
 */
function computeCVD(klines) {
  if (!klines.length) return [];
  let running = 0;
  return klines.map((k) => {
    const takerSell = k.volume - (k.takerBuyVolume ?? k.volume * 0.5);
    const delta = (k.takerBuyVolume ?? k.volume * 0.5) - takerSell;
    running += delta;
    return { ts: k.ts, cvd: running, delta };
  });
}

/**
 * CVD Divergence check: spot CVD rising while perp CVD flat/negative
 * returns a bias score in [-1, +1]: positive = spot-led accumulation.
 */
function cvdDivergenceBias(spotKlines, perpKlines) {
  const spotCvd = computeCVD(spotKlines);
  const perpCvd = computeCVD(perpKlines);
  if (spotCvd.length < 20 || perpCvd.length < 20) return 0;

  const lookback = 20;
  const spotSlope = spotCvd[spotCvd.length - 1].cvd - spotCvd[spotCvd.length - lookback].cvd;
  const perpSlope = perpCvd[perpCvd.length - 1].cvd - perpCvd[perpCvd.length - lookback].cvd;

  // Normalize slopes relative to recent volume
  const avgVol = spotKlines.slice(-lookback).reduce((s, k) => s + k.volume, 0) / lookback;
  if (!avgVol) return 0;

  const normalizedSpot = spotSlope / avgVol;
  const normalizedPerp = perpSlope / avgVol;

  // Spot-led accumulation: spot CVD rising, perp CVD flat or falling
  const divergence = normalizedSpot - normalizedPerp;
  return Math.max(-1, Math.min(1, divergence * 2));
}

// ─── VWAP Calculation ─────────────────────────────────────────────────────────

function computeVWAP(klines) {
  let cumulativePV = 0;
  let cumulativeVol = 0;
  return klines.map((k) => {
    const typical = (k.high + k.low + k.close) / 3;
    cumulativePV += typical * k.volume;
    cumulativeVol += k.volume;
    return { ts: k.ts, vwap: cumulativeVol ? cumulativePV / cumulativeVol : k.close };
  });
}

// ─── EMA ──────────────────────────────────────────────────────────────────────

function computeEMA(prices, period) {
  const k = 2 / (period + 1);
  const ema = [prices[0]];
  for (let i = 1; i < prices.length; i++) {
    ema.push(prices[i] * k + ema[i - 1] * (1 - k));
  }
  return ema;
}

// ─── SMA ──────────────────────────────────────────────────────────────────────

function computeSMA(prices, period) {
  const sma = [];
  for (let i = 0; i < prices.length; i++) {
    if (i < period - 1) {
      sma.push(null);
      continue;
    }
    const slice = prices.slice(i - period + 1, i + 1);
    sma.push(slice.reduce((a, b) => a + b, 0) / period);
  }
  return sma;
}

// ─── RSI ──────────────────────────────────────────────────────────────────────

function computeRSI(closes, period = 14) {
  if (closes.length < period + 1) return null;
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gains += diff;
    else losses -= diff;
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;
  const rsiArr = [];
  for (let i = period; i < closes.length; i++) {
    if (i > period) {
      const diff = closes[i] - closes[i - 1];
      avgGain = (avgGain * (period - 1) + Math.max(0, diff)) / period;
      avgLoss = (avgLoss * (period - 1) + Math.max(0, -diff)) / period;
    }
    const rs = avgLoss === 0 ? 100 : avgGain / avgLoss;
    rsiArr.push(100 - 100 / (1 + rs));
  }
  return rsiArr[rsiArr.length - 1];
}

// ─── ATR ──────────────────────────────────────────────────────────────────────

function computeATR(klines, period = 14) {
  if (klines.length < period + 1) return null;
  const trs = [];
  for (let i = 1; i < klines.length; i++) {
    const tr = Math.max(
      klines[i].high - klines[i].low,
      Math.abs(klines[i].high - klines[i - 1].close),
      Math.abs(klines[i].low - klines[i - 1].close)
    );
    trs.push(tr);
  }
  let atr = trs.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < trs.length; i++) {
    atr = (atr * (period - 1) + trs[i]) / period;
  }
  return atr;
}

// ─── Relative Volume ──────────────────────────────────────────────────────────

function computeRVOL(klines, baseline = 20) {
  if (klines.length < baseline + 1) return null;
  const avgVol = klines.slice(-baseline - 1, -1).reduce((s, k) => s + k.volume, 0) / baseline;
  return avgVol > 0 ? klines[klines.length - 1].volume / avgVol : null;
}

// ─── Swing High/Low Detector ──────────────────────────────────────────────────

function findSwingHighs(klines, lookback = 5) {
  const highs = [];
  for (let i = lookback; i < klines.length - lookback; i++) {
    const isHigh = klines.slice(i - lookback, i).every((k) => k.high <= klines[i].high) &&
      klines.slice(i + 1, i + lookback + 1).every((k) => k.high <= klines[i].high);
    if (isHigh) highs.push({ ts: klines[i].ts, price: klines[i].high, idx: i });
  }
  return highs;
}

function findSwingLows(klines, lookback = 5) {
  const lows = [];
  for (let i = lookback; i < klines.length - lookback; i++) {
    const isLow = klines.slice(i - lookback, i).every((k) => k.low >= klines[i].low) &&
      klines.slice(i + 1, i + lookback + 1).every((k) => k.low >= klines[i].low);
    if (isLow) lows.push({ ts: klines[i].ts, price: klines[i].low, idx: i });
  }
  return lows;
}

// ─── Main data bundle for a ticker ───────────────────────────────────────────

/**
 * Fetch all data needed for a ticker's scoring run.
 * Returns null if any critical fetch fails (Hyperliquid for HYPE, Binance otherwise).
 */
async function fetchTickerData(ticker) {
  const isHype = ticker === "HYPE";

  if (isHype) {
    return fetchHypeData();
  }

  const binanceSym = BINANCE_SYMBOLS[ticker];
  if (!binanceSym) throw new Error(`Unknown ticker: ${ticker}`);

  const [
    klines4h,
    klines1d,
    klines1h,
    spotKlines1h,
    oiCurrent,
    oiHist,
    funding,
    fundingHist,
    takerVol,
  ] = await Promise.all([
    fetchBinanceKlines(binanceSym, "4h", 100),
    fetchBinanceKlines(binanceSym, "1d", 60),
    fetchBinanceKlines(binanceSym, "1h", 60),
    fetchBinanceSpotKlines(binanceSym, "1h", 60).catch(() => null),
    fetchBinanceOI(binanceSym),
    fetchBinanceOIHistory(binanceSym, "4h", 20),
    fetchBinanceFunding(binanceSym),
    fetchBinanceFundingHistory(binanceSym, 8),
    fetchBinanceTakerVolume(binanceSym, "1h", 20).catch(() => []),
  ]);

  const closes4h = klines4h.map((k) => k.close);
  const closes1d = klines1d.map((k) => k.close);
  const closes1h = klines1h.map((k) => k.close);

  const atr4h = computeATR(klines4h, 14);
  const rsi4h = computeRSI(closes4h, 14);
  const rsi1d = computeRSI(closes1d, 14);
  const rvol1h = computeRVOL(klines1h, 20);
  const ema20_1d = computeEMA(closes1d, 20);
  const ema50_1d = computeEMA(closes1d, 50);
  const vwap4h = computeVWAP(klines4h);
  const swingHighs4h = findSwingHighs(klines4h, 5);
  const swingLows4h = findSwingLows(klines4h, 5);
  const cvdBias = spotKlines1h
    ? cvdDivergenceBias(spotKlines1h, klines1h)
    : 0;

  const oiDeltaPct = oiHist.length >= 2
    ? ((oiHist[oiHist.length - 1].oi - oiHist[0].oi) / Math.max(1e-9, oiHist[0].oi)) * 100
    : 0;

  const latestFunding8hBaseline = fundingHist.reduce((s, f) => s + f.rate, 0) / (fundingHist.length || 1);
  const currentFunding = funding.fundingRate;
  const fundingDeviation = currentFunding - latestFunding8hBaseline;

  const price = klines4h[klines4h.length - 1].close;
  const basis = funding.basis;
  const basisPct = price > 0 ? (basis / price) * 100 : 0;

  return {
    ticker,
    price,
    atr4h,
    rsi4h,
    rsi1d,
    rvol1h,
    ema20_1d: ema20_1d[ema20_1d.length - 1],
    ema50_1d: ema50_1d[ema50_1d.length - 1],
    vwap4h: vwap4h[vwap4h.length - 1]?.vwap,
    klines4h,
    klines1d,
    klines1h,
    swingHighs4h,
    swingLows4h,
    cvdBias,
    oiCurrent,
    oiDeltaPct,
    fundingRate: currentFunding,
    fundingDeviation,
    fundingHist,
    basisPct,
    takerVol,
    markPrice: funding.markPrice,
    indexPrice: funding.indexPrice,
  };
}

async function fetchHypeData() {
  const [meta, klines4h, klines1d, klines1h] = await Promise.all([
    fetchHyperliquidMeta("HYPE"),
    fetchHyperliquidKlines("HYPE", "4h", 100),
    fetchHyperliquidKlines("HYPE", "1d", 60),
    fetchHyperliquidKlines("HYPE", "1h", 60),
  ]);

  const closes4h = klines4h.map((k) => k.close);
  const closes1d = klines1d.map((k) => k.close);

  const atr4h = computeATR(klines4h, 14);
  const rsi4h = computeRSI(closes4h, 14);
  const rsi1d = computeRSI(closes1d, 14);
  const rvol1h = computeRVOL(klines1h, 20);
  const ema20_1d = computeEMA(closes1d, 20);
  const ema50_1d = computeEMA(closes1d, 50);
  const vwap4h = computeVWAP(klines4h);
  const swingHighs4h = findSwingHighs(klines4h, 5);
  const swingLows4h = findSwingLows(klines4h, 5);

  const oiDeltaPct = meta.prevDayPx > 0
    ? ((meta.markPx - meta.prevDayPx) / meta.prevDayPx) * 100
    : 0;

  return {
    ticker: "HYPE",
    price: meta.markPx,
    atr4h,
    rsi4h,
    rsi1d,
    rvol1h,
    ema20_1d: ema20_1d[ema20_1d.length - 1],
    ema50_1d: ema50_1d[ema50_1d.length - 1],
    vwap4h: vwap4h[vwap4h.length - 1]?.vwap,
    klines4h,
    klines1d,
    klines1h,
    swingHighs4h,
    swingLows4h,
    cvdBias: 0,
    oiCurrent: meta.openInterest,
    oiDeltaPct,
    fundingRate: meta.fundingRate,
    fundingDeviation: meta.fundingRate,
    fundingHist: [],
    basisPct: meta.oraclePx > 0
      ? ((meta.markPx - meta.oraclePx) / meta.oraclePx) * 100
      : 0,
    takerVol: [],
    markPrice: meta.markPx,
    indexPrice: meta.oraclePx,
  };
}

module.exports = {
  fetchTickerData,
  computeRSI,
  computeATR,
  computeEMA,
  computeSMA,
  computeVWAP,
  computeRVOL,
  computeCVD,
  cvdDivergenceBias,
  findSwingHighs,
  findSwingLows,
  BINANCE_SYMBOLS,
};
