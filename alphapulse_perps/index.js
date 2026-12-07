#!/usr/bin/env node
"use strict";

// ─── AlphaPulse Perps Engine v2 ───────────────────────────────────────────────
// Usage:
//   node index.js                 # live scan loop
//   node index.js --dry-run       # scan once, print scores, never fire discord
//   node index.js --test-signal   # send one test embed to verify webhook
//   node index.js --stats         # print performance tracker summary

require("dotenv").config({ path: require("path").join(__dirname, ".env") });

const { fetchTickerData } = require("./data/fetchers");
const { scoreSignal }     = require("./engine/gates");
const { checkMacroBlock } = require("./data/macro_calendar");
const { isDuplicate, isOnCooldown, recordAlert, pruneExpired, listActiveCooldowns, cooldownRemaining } = require("./state/store");
const { logShadow }        = require("./state/shadow_logger");
const { recordSignal, updateOutcomes, getStats } = require("./state/performance");
const { sendAlphaEmbed, sendTestEmbed }           = require("./discord/sender");

const TICKERS = ["BTC", "ETH", "SOL", "HYPE", "SUI", "LINK", "AVAX", "BNB", "OP", "ARB", "WIF", "BONK", "TIA", "SEI"];
const MIN_SCORE        = Number(process.env.ALPHAPULSE_MIN_SCORE        ?? 80);
const MIN_GATES        = 3; // 4 real gates — need at least 3 passing
const SCAN_INTERVAL_MIN = Number(process.env.ALPHAPULSE_SCAN_INTERVAL_MIN ?? 60);

const args             = process.argv.slice(2);
const IS_DRY_RUN       = args.includes("--dry-run");
const IS_TEST_SIGNAL   = args.includes("--test-signal");
const IS_STATS         = args.includes("--stats");

// ─── Score Breakdown Printer ──────────────────────────────────────────────────

function printScoreBreakdown(ticker, result) {
  const bar = (score, max) => "█".repeat(Math.round((score / max) * 20)).padEnd(20, "░");
  const g = result.gates;

  console.log(`\n${"═".repeat(70)}`);
  console.log(`  AlphaPulse v2 | ${result.direction} ${ticker}`);
  console.log(`  Score: ${Math.round(result.score)}/100  (raw ${Math.round(result.rawScore)}/100, ${result.gatesPassing}/4 gates passing)`);
  if (result.playbook) {
    console.log(`  Playbook ${result.playbook.playbook}: ${result.playbook.label}  +${result.playbook.bonus}pts bonus`);
  }
  console.log(`${"─".repeat(70)}`);
  console.log(`  Gate 1 — Order Flow    ${bar(g.orderFlow.score, 45)}  ${g.orderFlow.score}/45  ${g.orderFlow.pass ? "✅" : "❌"}`);
  console.log(`  Gate 2 — Structure     ${bar(g.structure.score, 30)}  ${g.structure.score}/30  ${g.structure.pass ? "✅" : "❌"}`);
  console.log(`  Gate 3 — Macro         ${bar(g.macro.score,     15)}  ${g.macro.score}/15  ${g.macro.pass ? "✅" : "❌"}`);
  console.log(`  Gate 4 — Risk/Reward   ${bar(g.risk.score,      10)}  ${g.risk.score}/10  ${g.risk.pass ? "✅" : "❌"}`);
  console.log(`${"─".repeat(70)}`);

  // Order Flow details
  const g1 = g.orderFlow.details;
  console.log(`  OI Quadrant:  ${g1.oiQuadrant} (${g1.oiPts}pts)`);
  console.log(`  CVD:          ${g1.cvdSignal} [${g1.cvdBias}]  (${g1.cvdPts}pts)`);
  console.log(`  Funding:      ${g1.fundingTag} — ${g1.fundingApr}  Z=${g1.fundingZ}`);
  console.log(`  Sweep:        ${g1.sweepTag}  (${g1.sweepPts}pts)`);

  // Structure details
  const g2 = g.structure.details;
  console.log(`  EMA:  ${g2.emaAlign}  VWAP: ${g2.vwapTag}`);
  console.log(`  RSI:  ${g2.rsiTag}  RSI4H=${g2.rsi4h}  RSI1D=${g2.rsi1d}  RVOL=${g2.rvol}x`);

  if (result.levels) {
    const l = result.levels;
    console.log(`\n  Entry: $${l.entry}  Stop: $${l.stop}  TP1: $${l.tp1}  TP2: $${l.tp2}  R:R ${l.rr}`);
  }

  console.log(`  Order Flow Tag: ${result.orderFlowTag}`);
  if (result.thesis) {
    console.log(`  Thesis: ${result.thesis[0]}`);
    if (result.thesis[1]) console.log(`          ${result.thesis[1]}`);
  }

  const qualifies = result.score >= MIN_SCORE && result.gatesPassing >= MIN_GATES && result.levels;
  if (qualifies) {
    console.log(`\n  ⚡ QUALIFIES (${Math.round(result.score)} ≥ ${MIN_SCORE}, ${result.gatesPassing}/4 gates)`);
  } else {
    const reasons = [];
    if (result.score < MIN_SCORE) reasons.push(`score ${Math.round(result.score)} < ${MIN_SCORE}`);
    if (result.gatesPassing < MIN_GATES) reasons.push(`${result.gatesPassing}/4 gates (need ${MIN_GATES})`);
    if (!result.levels) reasons.push("no valid R:R");
    console.log(`\n  ✗  Below threshold: ${reasons.join(" · ")}`);
  }
}

// ─── Single Scan Run ──────────────────────────────────────────────────────────

async function runScan(dryRun) {
  console.log(`\n[AlphaPulse] Scan — ${new Date().toUTCString()}  dry-run=${dryRun}`);
  pruneExpired();

  const macroBlock = checkMacroBlock();
  if (macroBlock.blocked) {
    console.log(`[AlphaPulse] MACRO BLOCK: ${macroBlock.reason} — skipping full scan`);
    return [];
  }
  console.log(`[AlphaPulse] Macro: ${macroBlock.status}`);

  // Always fetch BTC first for macro gate
  let btcData = null;
  try {
    btcData = await fetchTickerData("BTC");
  } catch (err) {
    console.warn(`[AlphaPulse] BTC fetch failed: ${err.message}`);
  }

  // Collect current prices for performance tracker
  const prices = {};
  const signals = [];

  for (const ticker of TICKERS) {
    try {
      if (!dryRun && isOnCooldown(ticker)) {
        const rem = Math.ceil(cooldownRemaining(ticker) / 3600000);
        console.log(`  ${ticker}: cooldown (${rem}h left)`);
        continue;
      }

      process.stdout.write(`  ${ticker}: fetching... `);
      const data = await fetchTickerData(ticker);
      prices[ticker] = data.price;

      const result = scoreSignal(data, ticker === "BTC" ? null : btcData, macroBlock);
      process.stdout.write(`${Math.round(result.score)}/100  ${result.gatesPassing}/4g  ${result.direction}\n`);

      if (dryRun) printScoreBreakdown(ticker, result);

      // Shadow log every setup >= 70 regardless of whether it fires
      const qualifies = result.score >= MIN_SCORE && result.gatesPassing >= MIN_GATES && result.levels;

      if (!dryRun) {
        if (!qualifies) {
          logShadow(result, { fired: false, reason: `score=${Math.round(result.score)} gates=${result.gatesPassing}` });
          continue;
        }
        if (isDuplicate(result)) {
          logShadow(result, { fired: false, reason: "duplicate" });
          console.log(`  ${ticker}: duplicate — skip`);
          continue;
        }
      }

      if (!qualifies) continue;
      signals.push(result);

      if (!dryRun) {
        try {
          await sendAlphaEmbed(result, process.env.ALPHAPULSE_DISCORD_WEBHOOK, false);
          recordAlert(result);
          recordSignal(result);
          logShadow(result, { fired: true });
          console.log(`  ✅ ${ticker}: fired (${Math.round(result.score)}/100)`);
        } catch (err) {
          console.error(`  ❌ ${ticker}: discord send failed — ${err.message}`);
        }
      }

    } catch (err) {
      console.warn(`  ${ticker}: error — ${err.message}`);
    }
  }

  // Update performance outcomes with current prices
  if (!dryRun && Object.keys(prices).length) {
    try { updateOutcomes(prices); } catch {}
  }

  if (!dryRun) {
    console.log(`[AlphaPulse] Scan done — ${signals.length} signal(s).`);
    const stats = getStats();
    if (stats.total > 0) {
      console.log(`[AlphaPulse] Perf: ${stats.total} closed  W/L ${stats.wins}/${stats.losses}  WR ${stats.winRate}  avgR ${stats.avgR}`);
    }
  }

  return signals;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  if (IS_TEST_SIGNAL) {
    console.log("[AlphaPulse] Sending test embed...");
    try {
      await sendTestEmbed(process.env.ALPHAPULSE_DISCORD_WEBHOOK);
      console.log("✅ Test embed sent.");
    } catch (err) {
      console.error(`❌ Failed: ${err.message}`);
      process.exit(1);
    }
    return;
  }

  if (IS_STATS) {
    const s = getStats();
    console.log("\n── AlphaPulse Performance Stats ──");
    console.log(`Open signals:   ${s.open}`);
    console.log(`Closed signals: ${s.total}`);
    console.log(`Wins / Losses:  ${s.wins} / ${s.losses}`);
    console.log(`Win Rate:       ${s.winRate}`);
    console.log(`TP1 Hit Rate:   ${s.tp1Rate}`);
    console.log(`Avg Realized R: ${s.avgR ?? "n/a"}`);
    return;
  }

  if (IS_DRY_RUN) {
    console.log("[AlphaPulse] Dry-run — no Discord sends.\n");
    await runScan(true);
    return;
  }

  console.log(`[AlphaPulse] Live loop  interval=${SCAN_INTERVAL_MIN}m  minScore=${MIN_SCORE}  minGates=${MIN_GATES}/4`);

  const active = listActiveCooldowns();
  if (active.length) {
    console.log(`[AlphaPulse] Active cooldowns: ${active.map((c) => `${c.ticker}(${c.direction})`).join(", ")}`);
  }

  const runAndSchedule = async () => {
    try { await runScan(false); }
    catch (err) { console.error(`[AlphaPulse] Scan error: ${err.message}`); }
    setTimeout(runAndSchedule, SCAN_INTERVAL_MIN * 60 * 1000);
  };

  await runAndSchedule();
}

main().catch((err) => {
  console.error(`[AlphaPulse] Fatal: ${err.message}`);
  process.exit(1);
});
