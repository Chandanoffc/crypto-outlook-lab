"use strict";

// ─── Performance Tracker ──────────────────────────────────────────────────────
// Records each fired signal, then tracks TP1 / TP2 / SL outcomes by
// checking price against the original levels on each scan cycle.
// Storage: alphapulse_perf.json (gitignored alongside the state file)

const fs = require("fs");
const path = require("path");

function perfPath() {
  return process.env.ALPHAPULSE_PERF_DB
    ? path.resolve(process.env.ALPHAPULSE_PERF_DB)
    : path.join(__dirname, "..", "alphapulse_perf.json");
}

function loadPerf() {
  try { return JSON.parse(fs.readFileSync(perfPath(), "utf8")); }
  catch { return { signals: {} }; }
}

function savePerf(data) {
  fs.writeFileSync(perfPath(), JSON.stringify(data, null, 2), "utf8");
}

/**
 * Record a newly fired signal.
 * id: unique string — ticker:direction:timestamp
 */
function recordSignal(result) {
  if (!result.levels) return;
  const data = loadPerf();
  const id = `${result.ticker}:${result.direction}:${Date.now()}`;

  data.signals[id] = {
    id,
    ticker: result.ticker,
    direction: result.direction,
    score: Math.round(result.score),
    playbook: result.playbook?.label ?? null,
    firedAt: new Date().toISOString(),
    levels: result.levels,
    outcome: "open",    // open | tp1 | tp2 | sl | expired
    tp1Hit: false,
    tp2Hit: false,
    slHit: false,
    mfe: null,          // max favorable excursion (price movement in direction)
    mae: null,          // max adverse excursion (worst drawdown against us)
    realizedR: null,
    closedAt: null,
    expireAt: new Date(Date.now() + 14 * 24 * 3600 * 1000).toISOString(), // 14-day window
  };

  savePerf(data);
  return id;
}

/**
 * Update open signals with current price from a fresh scan.
 * prices: { BTC: 95000, ETH: 3200, ... }
 */
function updateOutcomes(prices) {
  const data = loadPerf();
  const now = Date.now();
  let changed = false;

  for (const [id, sig] of Object.entries(data.signals)) {
    if (sig.outcome !== "open") continue;

    // Expire after 14 days
    if (new Date(sig.expireAt).getTime() < now) {
      sig.outcome = "expired";
      changed = true;
      continue;
    }

    const price = prices[sig.ticker];
    if (!price) continue;

    const { entry, stop, tp1, tp2 } = sig.levels;
    const isLong = sig.direction === "LONG";

    // MFE / MAE tracking
    const favorable = isLong ? price - entry : entry - price;
    const adverse   = isLong ? entry - price : price - entry;
    if (sig.mfe === null || favorable > sig.mfe) { sig.mfe = favorable; changed = true; }
    if (sig.mae === null || adverse > sig.mae)   { sig.mae = adverse;   changed = true; }

    const stopWidth = Math.abs(entry - stop);

    // Check TP2 first (highest target)
    if (!sig.tp2Hit && tp2) {
      const tp2Hit = isLong ? price >= tp2 : price <= tp2;
      if (tp2Hit) {
        sig.tp2Hit = true; sig.tp1Hit = true;
        sig.outcome = "tp2";
        sig.realizedR = stopWidth > 0 ? (Math.abs(tp2 - entry) / stopWidth).toFixed(2) : null;
        sig.closedAt = new Date().toISOString();
        changed = true; continue;
      }
    }

    // TP1
    if (!sig.tp1Hit && tp1) {
      const tp1Hit = isLong ? price >= tp1 : price <= tp1;
      if (tp1Hit) {
        sig.tp1Hit = true;
        // Don't close yet — keep tracking for TP2
        changed = true;
      }
    }

    // SL (only close if TP1 hasn't been hit yet — after TP1 we move stop to entry)
    if (!sig.tp1Hit) {
      const slHit = isLong ? price <= stop : price >= stop;
      if (slHit) {
        sig.slHit = true;
        sig.outcome = "sl";
        sig.realizedR = stopWidth > 0 ? -(Math.abs(entry - stop) / stopWidth).toFixed(2) : null;
        sig.closedAt = new Date().toISOString();
        changed = true;
      }
    } else {
      // TP1 hit: treat entry as stop (risk-free). SL at entry.
      const riskFreeStop = isLong ? price <= entry : price >= entry;
      if (riskFreeStop && sig.outcome === "open") {
        sig.outcome = "tp1";
        sig.realizedR = "0.0";
        sig.closedAt = new Date().toISOString();
        changed = true;
      }
    }
  }

  if (changed) savePerf(data);
}

/**
 * Compute win-rate summary across closed signals.
 */
function getStats() {
  const data = loadPerf();
  const closed = Object.values(data.signals).filter((s) => s.outcome !== "open");
  const wins   = closed.filter((s) => ["tp1", "tp2"].includes(s.outcome));
  const losses = closed.filter((s) => s.outcome === "sl");
  const rVals  = closed
    .filter((s) => s.realizedR !== null)
    .map((s) => parseFloat(s.realizedR));
  const avgR = rVals.length ? (rVals.reduce((a, b) => a + b, 0) / rVals.length).toFixed(2) : null;

  return {
    total: closed.length,
    open: Object.values(data.signals).filter((s) => s.outcome === "open").length,
    wins: wins.length,
    losses: losses.length,
    winRate: closed.length ? ((wins.length / closed.length) * 100).toFixed(1) + "%" : "n/a",
    avgR,
    tp1Rate: closed.length ? ((closed.filter((s) => s.tp1Hit).length / closed.length) * 100).toFixed(1) + "%" : "n/a",
  };
}

/**
 * List recent closed signals with outcomes.
 */
function getRecentOutcomes(limit = 20) {
  const data = loadPerf();
  return Object.values(data.signals)
    .filter((s) => s.outcome !== "open")
    .sort((a, b) => new Date(b.closedAt) - new Date(a.closedAt))
    .slice(0, limit);
}

module.exports = { recordSignal, updateOutcomes, getStats, getRecentOutcomes };
