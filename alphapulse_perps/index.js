#!/usr/bin/env node
"use strict";

// ─── AlphaPulse Perps Engine ──────────────────────────────────────────────────
// Standalone perpetual futures swing signal detector.
// Usage:
//   node index.js                 # live scan loop
//   node index.js --dry-run       # scan once, print scores, never fire discord
//   node index.js --test-signal   # send one test embed to verify webhook

require("dotenv").config({ path: require("path").join(__dirname, ".env") });

const { fetchTickerData } = require("./data/fetchers");
const { scoreSignal } = require("./engine/gates");
const { isDuplicate, isOnCooldown, recordAlert, pruneExpired, listActiveCooldowns } = require("./state/store");
const { sendAlphaEmbed, sendTestEmbed } = require("./discord/sender");

const TICKERS = ["BTC", "ETH", "SOL", "HYPE", "SUI", "LINK", "AVAX", "BNB"];
const MIN_SCORE = Number(process.env.ALPHAPULSE_MIN_SCORE ?? 80);
const MIN_GATES = 4;
const SCAN_INTERVAL_MIN = Number(process.env.ALPHAPULSE_SCAN_INTERVAL_MIN ?? 15);

const args = process.argv.slice(2);
const IS_DRY_RUN = args.includes("--dry-run");
const IS_TEST_SIGNAL = args.includes("--test-signal");

// ─── Score Breakdown Printer ──────────────────────────────────────────────────

function printScoreBreakdown(ticker, result) {
  const bar = (score, max) => "█".repeat(Math.round((score / max) * 20)).padEnd(20, "░");
  const g = result.gates;

  console.log(`\n${"═".repeat(60)}`);
  console.log(`  AlphaPulse | ${result.direction} ${ticker}  →  ${Math.round(result.score)}/100  (${result.gatesPassing}/5 gates)`);
  console.log(`${"─".repeat(60)}`);
  console.log(`  Gate 1 — Order Flow    ${bar(g.orderFlow.score, 35)}  ${g.orderFlow.score}/35  ${g.orderFlow.pass ? "✅" : "❌"}`);
  console.log(`  Gate 2 — Structure     ${bar(g.structure.score, 25)}  ${g.structure.score}/25  ${g.structure.pass ? "✅" : "❌"}`);
  console.log(`  Gate 3 — Macro         ${bar(g.macro.score, 15)}  ${g.macro.score}/15  ${g.macro.pass ? "✅" : "❌"}`);
  console.log(`  Gate 4 — Risk/Reward   ${bar(g.risk.score, 15)}  ${g.risk.score}/15  ${g.risk.pass ? "✅" : "❌"}`);
  console.log(`  Gate 5 — Anti-Spam     ${bar(g.antispam.score, 10)}  ${g.antispam.score}/10  ✅`);
  console.log(`${"─".repeat(60)}`);

  if (result.levels) {
    const l = result.levels;
    console.log(`  Entry:  ${l.entry}  |  Stop: ${l.stop}  |  TP1: ${l.tp1}  |  TP2: ${l.tp2}  |  R:R ${l.rr}`);
  }

  console.log(`  Order Flow: ${result.orderFlowTag}`);
  if (result.thesis) {
    console.log(`  Thesis: ${result.thesis[0]}`);
    if (result.thesis[1]) console.log(`          ${result.thesis[1]}`);
  }

  const m = result.metrics;
  console.log(`  Funding: ${(m.fundingRate * 100).toFixed(4)}%  |  OI Δ: ${m.oiDeltaPct?.toFixed(2)}%  |  CVD: ${m.cvdBias?.toFixed(3)}  |  RVOL: ${m.rvol?.toFixed(2)}x  |  RSI(4H): ${m.rsi4h?.toFixed(1)}`);

  const qualifies = result.score >= MIN_SCORE && result.gatesPassing >= MIN_GATES;
  if (qualifies) {
    console.log(`\n  ⚡ QUALIFIES (score ${Math.round(result.score)} ≥ ${MIN_SCORE}, ${result.gatesPassing} gates)`);
  } else {
    const reason = result.score < MIN_SCORE
      ? `score ${Math.round(result.score)} < ${MIN_SCORE}`
      : `only ${result.gatesPassing} gates pass (need ${MIN_GATES})`;
    console.log(`\n  ✗  Below threshold: ${reason}`);
  }
}

// ─── Single Scan Run ──────────────────────────────────────────────────────────

async function runScan(dryRun) {
  console.log(`\n[AlphaPulse] Scan started — ${new Date().toUTCString()}  (dry-run: ${dryRun})`);
  pruneExpired();

  // Always fetch BTC first for macro gate
  let btcData = null;
  try {
    btcData = await fetchTickerData("BTC");
  } catch (err) {
    console.warn(`[AlphaPulse] BTC data fetch failed: ${err.message} — macro gate will be skipped`);
  }

  const signals = [];

  for (const ticker of TICKERS) {
    try {
      if (!dryRun && isOnCooldown(ticker)) {
        const { cooldownRemaining } = require("./state/store");
        const rem = Math.ceil(cooldownRemaining(ticker) / 3600000);
        console.log(`  ${ticker}: on cooldown (${rem}h remaining)`);
        continue;
      }

      process.stdout.write(`  ${ticker}: fetching... `);
      const data = await fetchTickerData(ticker);
      const result = scoreSignal(data, ticker === "BTC" ? null : btcData);

      process.stdout.write(`score ${Math.round(result.score)}/100  (${result.gatesPassing} gates)  ${result.direction}\n`);

      if (dryRun) {
        printScoreBreakdown(ticker, result);
      }

      const qualifies = result.score >= MIN_SCORE && result.gatesPassing >= MIN_GATES;
      if (!qualifies) continue;

      if (!dryRun && isDuplicate(result)) {
        console.log(`  ${ticker}: duplicate signal — skipping`);
        continue;
      }

      signals.push(result);

      if (!dryRun) {
        try {
          await sendAlphaEmbed(result, process.env.ALPHAPULSE_DISCORD_WEBHOOK, false);
          recordAlert(result);
          console.log(`  ✅ ${ticker}: signal fired (${Math.round(result.score)}/100)`);
        } catch (err) {
          console.error(`  ❌ ${ticker}: discord send failed — ${err.message}`);
        }
      }

    } catch (err) {
      console.warn(`  ${ticker}: error — ${err.message}`);
    }
  }

  if (dryRun && signals.length === 0) {
    console.log("\n[AlphaPulse] No qualifying signals this scan (dry-run).");
  } else if (!dryRun) {
    console.log(`\n[AlphaPulse] Scan complete — ${signals.length} signal(s) fired.`);
  }

  return signals;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  if (IS_TEST_SIGNAL) {
    console.log("[AlphaPulse] Sending test embed to Discord webhook...");
    try {
      await sendTestEmbed(process.env.ALPHAPULSE_DISCORD_WEBHOOK);
      console.log("✅ Test embed sent successfully.");
    } catch (err) {
      console.error(`❌ Test embed failed: ${err.message}`);
      process.exit(1);
    }
    return;
  }

  if (IS_DRY_RUN) {
    console.log("[AlphaPulse] Dry-run mode — scanning once, no Discord sends.\n");
    await runScan(true);
    return;
  }

  // Live loop
  console.log(`[AlphaPulse] Starting live scan loop (interval: ${SCAN_INTERVAL_MIN}m, min score: ${MIN_SCORE})`);

  const activeCooldowns = listActiveCooldowns();
  if (activeCooldowns.length) {
    console.log(`[AlphaPulse] Active cooldowns: ${activeCooldowns.map((c) => `${c.ticker}(${c.direction})`).join(", ")}`);
  }

  const runAndSchedule = async () => {
    try {
      await runScan(false);
    } catch (err) {
      console.error(`[AlphaPulse] Scan error: ${err.message}`);
    }
    setTimeout(runAndSchedule, SCAN_INTERVAL_MIN * 60 * 1000);
  };

  await runAndSchedule();
}

main().catch((err) => {
  console.error(`[AlphaPulse] Fatal: ${err.message}`);
  process.exit(1);
});
