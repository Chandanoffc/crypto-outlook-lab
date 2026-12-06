"use strict";

// ─── Shadow Logger ────────────────────────────────────────────────────────────
// Records every setup scoring >= 70/100 (even those that don't fire Discord)
// to a JSON-lines file for backtesting and tuning.
// File: alphapulse_shadow.jsonl next to index.js

const fs = require("fs");
const path = require("path");

function shadowPath() {
  return process.env.ALPHAPULSE_SHADOW_LOG
    ? path.resolve(process.env.ALPHAPULSE_SHADOW_LOG)
    : path.join(__dirname, "..", "alphapulse_shadow.jsonl");
}

const SHADOW_MIN_SCORE = Number(process.env.ALPHAPULSE_SHADOW_MIN_SCORE ?? 70);

/**
 * Append one record if the setup meets the shadow threshold.
 * Never throws — logging failure must not affect the main scan loop.
 */
function logShadow(result, { fired = false, reason = null } = {}) {
  if (result.score < SHADOW_MIN_SCORE) return;

  const record = {
    ts: new Date().toISOString(),
    ticker: result.ticker,
    direction: result.direction,
    score: Math.round(result.score),
    rawScore: Math.round(result.rawScore ?? result.score),
    gatesPassing: result.gatesPassing,
    playbook: result.playbook ? `${result.playbook.playbook}:${result.playbook.label}` : null,
    fired,
    skipReason: fired ? null : reason,
    levels: result.levels
      ? {
          entry: result.levels.entry,
          stop: result.levels.stop,
          tp1: result.levels.tp1,
          tp2: result.levels.tp2,
          rr: result.levels.rr,
        }
      : null,
    metrics: {
      fundingApr: result.metrics?.fundingApr,
      fundingZ: result.metrics?.fundingZ,
      oiDeltaPct: result.metrics?.oiDeltaPct,
      cvdBias: result.metrics?.cvdBias,
      rvol: result.metrics?.rvol,
      rsi4h: result.metrics?.rsi4h,
      basisPct: result.metrics?.basisPct,
    },
    orderFlowTag: result.orderFlowTag,
    thesis: result.thesis,
  };

  try {
    fs.appendFileSync(shadowPath(), JSON.stringify(record) + "\n", "utf8");
  } catch (err) {
    console.warn(`[Shadow] write failed: ${err.message}`);
  }
}

/**
 * Read recent shadow log entries (last N lines).
 */
function readShadowLog(limit = 50) {
  try {
    const content = fs.readFileSync(shadowPath(), "utf8");
    const lines = content.trim().split("\n").filter(Boolean);
    return lines
      .slice(-limit)
      .map((l) => {
        try { return JSON.parse(l); } catch { return null; }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

module.exports = { logShadow, readShadowLog, SHADOW_MIN_SCORE };
