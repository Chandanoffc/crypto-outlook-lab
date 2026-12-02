"use strict";

// ─── State & Cooldown Store (JSON file) ──────────────────────────────────────
// Pure-JS persistence: no native deps, survives restarts.
// State is stored in alphapulse_state.json next to index.js.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

function statePath() {
  return process.env.ALPHAPULSE_STATE_DB
    ? path.resolve(process.env.ALPHAPULSE_STATE_DB).replace(/\.db$/, ".json")
    : path.join(__dirname, "..", "alphapulse_state.json");
}

function loadState() {
  const p = statePath();
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return { hashes: {}, cooldowns: {} };
  }
}

function saveState(state) {
  fs.writeFileSync(statePath(), JSON.stringify(state, null, 2), "utf8");
}

function buildSignalHash(result) {
  const levels = result.levels;
  if (!levels) return null;
  const bucket = Math.round(levels.entry / Math.max(1, levels.entry * 0.005));
  const key = `${result.ticker}:${result.direction}:${bucket}`;
  return crypto.createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function isDuplicate(result) {
  const hash = buildSignalHash(result);
  if (!hash) return false;
  const state = loadState();
  const entry = state.hashes[hash];
  return !!(entry && entry.expiresAt > Date.now());
}

function isOnCooldown(ticker) {
  const state = loadState();
  const entry = state.cooldowns[ticker];
  return !!(entry && entry.expiresAt > Date.now());
}

function cooldownRemaining(ticker) {
  const state = loadState();
  const entry = state.cooldowns[ticker];
  if (!entry) return 0;
  return Math.max(0, entry.expiresAt - Date.now());
}

function recordAlert(result) {
  const hash = buildSignalHash(result);
  const now = Date.now();
  const hours = Number(process.env.ALPHAPULSE_COOLDOWN_HOURS ?? 18);
  const expiresAt = now + hours * 3600 * 1000;

  const state = loadState();

  if (hash) {
    state.hashes[hash] = {
      ticker: result.ticker,
      direction: result.direction,
      score: Math.round(result.score),
      alertedAt: now,
      expiresAt,
    };
  }

  state.cooldowns[result.ticker] = {
    direction: result.direction,
    lastAlertAt: now,
    expiresAt,
  };

  saveState(state);
}

function pruneExpired() {
  const now = Date.now();
  const state = loadState();
  for (const hash of Object.keys(state.hashes)) {
    if (state.hashes[hash].expiresAt <= now) delete state.hashes[hash];
  }
  for (const ticker of Object.keys(state.cooldowns)) {
    if (state.cooldowns[ticker].expiresAt <= now) delete state.cooldowns[ticker];
  }
  saveState(state);
}

function clearCooldown(ticker) {
  const state = loadState();
  delete state.cooldowns[ticker];
  saveState(state);
}

function listActiveCooldowns() {
  const now = Date.now();
  const state = loadState();
  return Object.entries(state.cooldowns)
    .filter(([, v]) => v.expiresAt > now)
    .map(([ticker, v]) => ({ ticker, direction: v.direction, lastAlertAt: v.lastAlertAt, expiresAt: v.expiresAt }))
    .sort((a, b) => b.lastAlertAt - a.lastAlertAt);
}

module.exports = {
  isDuplicate,
  isOnCooldown,
  cooldownRemaining,
  recordAlert,
  pruneExpired,
  clearCooldown,
  listActiveCooldowns,
};
