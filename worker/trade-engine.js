"use strict";
/**
 * trade-engine.js — persistent VPS worker.
 *
 * Runs a 30-second loop that replaces the Vercel cron (api/meme-mark.js).
 * No time limits, no cold starts, no lock races.
 *
 * Start:  node worker/trade-engine.js
 * Prod:   pm2 start worker/trade-engine.js --name soloris-engine
 *
 * Env vars required (same as Vercel):
 *   DATABASE_URL, HELIUS_API_KEY, TRADING_WALLET_PRIVKEY
 *
 * Env vars optional:
 *   TICK_MS          — loop interval in ms (default 30000)
 *   DISCORD_WEBHOOK  — fallback webhook if DB has none set
 */

require("dotenv").config({ path: require("path").resolve(__dirname, "../.env") });

const { hasDatabase, getRuntimeState, upsertRuntimeState } = require("../lib/neon-db");
const { defaultState: memeDefault, runMemeAutoScan, checkMemeMilestones, fireMilestonePending } = require("../lib/meme-autoscan");
const { checkPaperTrades } = require("../lib/meme-papertrades");
const { buyToken, sellToken, getTokenBalance, topUpSolIfNeeded, closeEmptyTokenAccounts, REAL_TRADE_USDC } = require("../lib/solana-trader");

const PRICE_TICK_MS        = parseInt(process.env.PRICE_TICK_MS || "15000");
const TICK_MS              = parseInt(process.env.TICK_MS || "30000");
const SCAN_EVERY_MS        = 120_000;
const SOL_REGIME_DROP_PCT  = -2.5;   // pause new buys if SOL drops >2.5% in 1h
const SOL_REGIME_CHECK_MS  = 5 * 60 * 1000; // re-check SOL regime every 5 min

// ── State held in memory between ticks ───────────────────────────────────────
let memeState        = memeDefault();
let lastScanAt       = 0;
let consecutiveFails = 0;
let closedTradeCount = 0;
let lastCleanupAt    = 0;
let lastDailyReportAt = 0;
let stateDirty       = false; // only save to DB when state actually changed
let cachedSettings    = {};
let settingsCachedAt  = 0;
const SETTINGS_TTL    = 5 * 60 * 1000;
let solRegimePaused   = false; // true when SOL is in risk-off mode (>2.5% drop in 1h)
let lastSolRegimeAt   = 0;
const MAX_CONSECUTIVE_FAILS = 5;

// ── Logging ───────────────────────────────────────────────────────────────────
function log(msg, ...args) {
  console.log(`[${new Date().toISOString()}] ${msg}`, ...args);
}
function err(msg, ...args) {
  console.error(`[${new Date().toISOString()}] ERROR ${msg}`, ...args);
}

// ── Load state from DB on startup ─────────────────────────────────────────────
async function loadState() {
  if (!hasDatabase()) { log("No DATABASE_URL — running without persistence"); return; }
  const row = await getRuntimeState("meme-autoscan");
  if (row?.state) {
    memeState = { ...memeDefault(), ...row.state };
    // Restore persisted timestamps so restarts don't re-trigger one-per-day actions
    if (row.state._lastScanAt)        lastScanAt        = row.state._lastScanAt;
    if (row.state._lastDailyReportAt) lastDailyReportAt = row.state._lastDailyReportAt;
    if (row.state._lastCleanupAt)     lastCleanupAt     = row.state._lastCleanupAt;
    log("State loaded — %d open trades", (memeState.paperTrades?.trades || []).filter(t => t.status === "open").length);
  }
}

// ── Settings from memescreener row (cached 5 min) ────────────────────────────
async function getSettings() {
  if (!hasDatabase()) return {};
  if (Date.now() - settingsCachedAt < SETTINGS_TTL) return cachedSettings;
  const row = await getRuntimeState("memescreener");
  cachedSettings   = row?.state?.settings || {};
  settingsCachedAt = Date.now();
  return cachedSettings;
}

// ── SOL regime circuit breaker ────────────────────────────────────────────────
// Fetches SOL 1h price change from DexScreener. If SOL drops >2.5% in 1h,
// pause new buys — memecoins correlate strongly with SOL risk-off moves.
async function checkSolRegime() {
  const now = Date.now();
  if (now - lastSolRegimeAt < SOL_REGIME_CHECK_MS) return; // use cached value
  lastSolRegimeAt = now;
  try {
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), 8000);
    const r = await fetch("https://api.dexscreener.com/latest/dex/tokens/So11111111111111111111111111111111111111112", { signal: ctrl.signal });
    const d = await r.json();
    clearTimeout(tid);
    const sol = (d.pairs || []).find(p => p.chainId === "solana" && p.quoteToken?.symbol === "USDC");
    if (!sol) return;
    const h1Change = sol.priceChange?.h1 ?? 0;
    const wasPaused = solRegimePaused;
    solRegimePaused = h1Change <= SOL_REGIME_DROP_PCT;
    if (solRegimePaused && !wasPaused) log("SOL regime: RISK-OFF (1h change %s%%) — pausing new buys", h1Change.toFixed(1));
    if (!solRegimePaused && wasPaused) log("SOL regime: RISK-ON (1h change %s%%) — resuming new buys", h1Change.toFixed(1));
  } catch { /* non-fatal — keep prior cached value */ }
}

// ── Save state only when dirty ────────────────────────────────────────────────
async function saveIfDirty(force = false) {
  if (!hasDatabase()) return;
  if (!stateDirty && !force) return;
  await upsertRuntimeState("meme-autoscan", memeState);
  stateDirty = false;
}

// ── Price tick (fast — runs every 15s independently of buys) ──────────────────
// Checks prices, fires SL/TP, executes sells. Never blocked by buy transactions.
async function priceTick() {
  log("priceTick() start");
  const now      = Date.now();
  const settings = await getSettings();
  log("priceTick() settings loaded");
  const webhook          = settings.discordWebhook   || process.env.DISCORD_WEBHOOK || "";
  const liveTradeWebhook = settings.liveTradeWebhook || process.env.LIVE_TRADE_WEBHOOK || webhook;

  // ── 1. Price checks + paper trade TP/SL ────────────────────────────────────
  const [paperResult, msRaw] = await Promise.all([
    checkPaperTrades(memeState.paperTrades),
    checkMemeMilestones(memeState, { webhook }),
  ]);

  if (paperResult?.closedTrades?.length) stateDirty = true;
  if (paperResult?.partialExits?.length) stateDirty = true;
  if (msRaw?.pending?.length) stateDirty = true;

  await saveIfDirty();

  const milestonesFired = await fireMilestonePending(msRaw?.pending);
  if (milestonesFired) log("Milestones fired: %d", milestonesFired);

  // ── 2a. Partial exits (house-money strategy) ───────────────────────────────
  // At +110% sell 50%, at +200% sell 25% more. Remainder rides on free money.
  if ((paperResult?.partialExits || []).length && process.env.TRADING_WALLET_PRIVKEY) {
    for (const { trade, level, fraction, gainPct } of paperResult.partialExits) {
      if (!trade.realTrade || trade.realTrade.status !== "open") continue;
      log("Partial exit L%d for %s at +%s%% — selling %d%%…", level, trade.symbol, gainPct.toFixed(0), fraction * 100);
      try {
        const onChainBalance = await getTokenBalance(trade.mint);
        if (onChainBalance <= 0) {
          log("No on-chain balance for partial exit %s — skipping", trade.symbol);
          continue;
        }
        const sellAmount = onChainBalance * fraction * 0.999; // 0.1% buffer — float precision vs on-chain raw amount
        const result     = await sellToken(trade.mint, sellAmount);
        trade.realTrade.partialExits = trade.realTrade.partialExits || [];
        trade.realTrade.partialExits.push({
          level, fraction, gainPct: parseFloat(gainPct.toFixed(1)),
          usdcReceived: result.usdcReceived, txSig: result.txSig, soldAt: now,
        });
        log("Partial exit L%d %s → $%s USDC (tx %s)", level, trade.symbol, result.usdcReceived.toFixed(2), result.txSig);
        sendDiscordPartialExit(liveTradeWebhook, trade, result, level, fraction, gainPct);
      } catch (e) {
        err("Partial exit L%d failed for %s: %s", level, trade.symbol, e.message);
        // Reset flag so it retries next tick
        if (level === 1) trade.partialExit1Done = false;
        if (level === 2) trade.partialExit2Done = false;
      }
      await saveIfDirty(true);
    }
  }

  // ── 2. Real sells for closed paper trades ──────────────────────────────────
  // Sells are retried forever — never abandon. Every 5th failure sends a Discord
  // alert so the user can manually intervene if the token is truly dead.
  const stuckSells = (memeState.paperTrades.trades || []).filter(t =>
    t.status !== "open" &&
    (t.realTrade?.status === "open" || t.realTrade?.status === "sell_failed")
    // dead_token and dust_closed are intentionally excluded — no point retrying
  );
  const tradesToSell = [
    ...(paperResult?.closedTrades || []).filter(t => t.realTrade?.status === "open"),
    ...stuckSells.filter(s => !(paperResult?.closedTrades || []).some(c => c.mint === s.mint)),
  ];

  if (tradesToSell.length && process.env.TRADING_WALLET_PRIVKEY) {
    for (const trade of tradesToSell) {
      if (!trade.realTrade || (trade.realTrade.status !== "open" && trade.realTrade.status !== "sell_failed")) continue;
      const isRetry = !paperResult?.closedTrades?.some(c => c.mint === trade.mint);
      log("%sSelling %s (%s)…", isRetry ? "[retry] " : "", trade.symbol, trade.closeReason || "closed");
      try {
        const onChainBalance = await getTokenBalance(trade.mint);
        if (onChainBalance <= 0) {
          log("No on-chain balance for %s — marking as manually closed", trade.symbol);
          trade.realTrade.status      = "closed";
          trade.realTrade.closedAt    = now;
          trade.realTrade.manualClose = true;
        } else {
          const sellRetry = trade.realTrade.sellRetryCount || 0;
          const result = await sellToken(trade.mint, onChainBalance, sellRetry);
          trade.realTrade.status        = "closed";
          trade.realTrade.exitTxSig     = result.txSig;
          trade.realTrade.usdcReceived  = result.usdcReceived;
          trade.realTrade.actualExit    = result.actualPrice;
          trade.realTrade.sellFeeDragPct = result.feeDragPct;
          trade.realTrade.closedAt      = now;
          const totalFee = ((trade.realTrade.buyFeeDragPct || 0) + (result.feeDragPct || 0));
          log("Sold %s → $%s USDC (tx %s, slippage %dbps, round-trip fee drag ~%s%%)", trade.symbol, result.usdcReceived.toFixed(2), result.txSig, result.slippageBps, totalFee.toFixed(1));
          sendDiscordSell(liveTradeWebhook, trade, result);
          // Reclaim ATA rent after full sell (~0.002 SOL / ~$0.30 per closed account)
          closeEmptyTokenAccounts().then(n => { if (n > 0) log("Reclaimed %d empty ATA(s) (~%s SOL)", n, (n * 0.002).toFixed(3)); }).catch(() => {});
        }
      } catch (e) {
        const isDeadToken = e.message.includes("NO_ROUTES_FOUND") || e.message.includes("No routes found");
        const isDust      = e.message.startsWith("DUST_AMOUNT");
        if (isDust) {
          // Dust remaining after partial exits — not worth selling, close cleanly.
          trade.realTrade.status    = "dust_closed";
          trade.realTrade.closedAt  = now;
          trade.realTrade.sellError = e.message;
          err("Dust position %s — below $0.10 value, marking closed", trade.symbol);
          if (liveTradeWebhook) {
            fetch(liveTradeWebhook, { method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ embeds: [{ color: 0x6b7280,
                title: `🧹 DUST CLOSED — ${trade.symbol}`,
                description: `Remaining position in **${trade.symbol}** is worth less than $0.10 (dust from partial exits).\nMarked as closed — no further sell attempts.`,
                footer: { text: "Soloris · Dust Closed" }, timestamp: new Date().toISOString(),
              }] }),
            }).catch(() => {});
          }
        } else if (isDeadToken) {
          // No liquidity — token is dead/rugged. Stop retrying, mark closed at $0.
          trade.realTrade.status    = "dead_token";
          trade.realTrade.closedAt  = now;
          trade.realTrade.sellError = e.message;
          err("Dead token %s — no routes found, marking closed (balance is worthless)", trade.symbol);
          if (liveTradeWebhook) {
            fetch(liveTradeWebhook, { method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ embeds: [{ color: 0x6b7280,
                title: `💀 DEAD TOKEN — ${trade.symbol}`,
                description: `No liquidity routes found for **${trade.symbol}**.\nToken is likely rugged/dead. Marked as closed at $0.\nNo further sell attempts will be made.`,
                footer: { text: "Soloris · Dead Token" }, timestamp: new Date().toISOString(),
              }] }),
            }).catch(() => {});
          }
        } else {
          const sellRetryCount = (trade.realTrade.sellRetryCount || 0) + 1;
          trade.realTrade.status         = "sell_failed";
          trade.realTrade.sellError      = e.message;
          trade.realTrade.sellRetryCount = sellRetryCount;
          err("Sell failed for %s (attempt %d): %s", trade.symbol, sellRetryCount, e.message);
          if (sellRetryCount % 5 === 0 && liveTradeWebhook) {
            fetch(liveTradeWebhook, { method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ embeds: [{ color: 0xff0000,
                title: `⚠️ SELL STUCK — ${trade.symbol} (${sellRetryCount} attempts)`,
                description: `Cannot sell **${trade.symbol}** after ${sellRetryCount} attempts.\nReason: ${trade.closeReason || "closed"}\nError: ${e.message}\n\n**Please sell manually on Jupiter.**`,
                footer: { text: "Soloris · Sell Alert" }, timestamp: new Date().toISOString(),
              }] }),
            }).catch(() => {});
          }
        }
      }
      await saveIfDirty(true);
    }
  }

  // ── 3. SOL top-up after sells ─────────────────────────────────────────────
  const justSold = tradesToSell.filter(t => t.realTrade?.status === "closed" && !t.realTrade?.manualClose).length;
  if (justSold > 0 && process.env.TRADING_WALLET_PRIVKEY) {
    closedTradeCount += justSold;
    try {
      const topUp = await topUpSolIfNeeded();
      if (topUp) log("SOL topped up: swapped $%d USDC → SOL (was %s SOL, tx %s)", topUp.usdcSpent, topUp.solBefore.toFixed(4), topUp.txSig);
    } catch (e) {
      err("SOL top-up failed: %s", e.message);
    }
  }

  return { justSold };
}

// ── Main tick (30s — buys + signal scan only) ─────────────────────────────────
// priceTick() runs every 15s via priceLoop() — do NOT call it here too.
// Calling it from both loops causes concurrent duplicate sell attempts on the same trade.
async function tick() {
  log("tick() start");
  const now      = Date.now();
  const settings = await getSettings();
  log("tick() settings loaded");
  const webhook          = settings.discordWebhook   || process.env.DISCORD_WEBHOOK || "";
  const liveTradeWebhook = settings.liveTradeWebhook || process.env.LIVE_TRADE_WEBHOOK || webhook;
  const liveEnabled      = !!(process.env.TRADING_WALLET_PRIVKEY) && !settings.liveTrading?.paused;

  // ── Daily report at midnight UTC ─────────────────────────────────────────
  const REPORT_EVERY_MS = 24 * 60 * 60 * 1000;
  if (now - lastDailyReportAt >= REPORT_EVERY_MS) {
    lastDailyReportAt = now;
    memeState._lastDailyReportAt = now; // persist so restarts don't retrigger
    sendDailyReport(liveTradeWebhook, memeState.paperTrades?.trades || []);
    log("Daily report sent");
    stateDirty = true;
  }

  const CLEANUP_EVERY_MS = 24 * 60 * 60 * 1000;
  if (now - lastCleanupAt >= CLEANUP_EVERY_MS && process.env.TRADING_WALLET_PRIVKEY) {
    lastCleanupAt = now;
    memeState._lastCleanupAt = now;
    log("Running daily token account cleanup…");
    try {
      const closed = await closeEmptyTokenAccounts();
      log("Closed %d empty token accounts (reclaimed ~%s SOL)", closed, (closed * 0.002).toFixed(3));
    } catch (e) {
      err("Token account cleanup failed: %s", e.message);
    }
  }

  // ── 5. Signal scan (every 2 min) ───────────────────────────────────────────
  if (now - lastScanAt >= SCAN_EVERY_MS) {
    lastScanAt = now;
    memeState._lastScanAt = now;
    const scanResult = await runMemeAutoScan(memeState, { webhook });
    if (scanResult?.newTrades?.length) {
      log("New signals: %d — buying immediately", scanResult.newTrades.length);
      stateDirty = true;
      // Save state before buy so trade record exists if engine crashes mid-buy
      await saveIfDirty(true);
    } else {
      await saveIfDirty(true);
    }
  }

  // ── 6. Real buys ────────────────────────────────────────────────────────────
  const MAX_BUY_RETRIES   = 5;
  const MAX_SIGNAL_AGE_MS = 15 * 60 * 1000;
  const MAX_OPEN_REAL     = 4;
  await checkSolRegime();
  if (liveEnabled) {
    const openRealCount = (memeState.paperTrades.trades || [])
      .filter(t => t.status === "open" && t.realTrade?.status === "open").length;

    const toBuy = (memeState.paperTrades.trades || []).filter(pt =>
      pt.status === "open" &&
      (!pt.realTrade ||
        pt.realTrade.status === "pending_buy" ||
        (pt.realTrade.status === "buy_failed" && (pt.realTrade.retryCount || 0) < MAX_BUY_RETRIES))
    );

    if (toBuy.length) {
      // Buy serially (not parallel) so the concurrent count updates between each buy.
      // Parallel buys all read openRealCount=N at the same time and all pass the cap check,
      // causing a buy storm on startup when many signals are queued.
      log("Buying %d signal(s) serially…", toBuy.length);

      for (const pt of toBuy) {
        // Re-check concurrent count before each buy — may have changed from prior iteration
        const currentOpenCount = (memeState.paperTrades.trades || [])
          .filter(t => t.status === "open" && t.realTrade?.status === "open").length;

        // Reject signals older than 15 min — entry price has moved too much since detection.
        // Use ?? (not ||) so openedAt=0 is treated as epoch, not as "now".
        const signalAgeMs = now - (pt.openedAt ?? now);
        if (signalAgeMs > MAX_SIGNAL_AGE_MS && !pt.realTrade) {
          pt.realTrade = { status: "buy_failed", error: "Signal too stale (>15 min)", retryCount: MAX_BUY_RETRIES };
          stateDirty = true;
          err("Skipping stale signal %s (detected %dm ago)", pt.symbol, Math.round(signalAgeMs / 60000));
          continue;
        }
        // SOL circuit breaker — pause new entries when SOL is in risk-off mode.
        // If the signal has been blocked by SOL regime past its 15 min window, expire it now
        // rather than letting it loop indefinitely (the BUFFVAULT trap).
        if (solRegimePaused && !pt.realTrade) {
          if (signalAgeMs > MAX_SIGNAL_AGE_MS) {
            pt.realTrade = { status: "buy_failed", error: "Signal expired during SOL regime block", retryCount: MAX_BUY_RETRIES };
            stateDirty = true;
            err("Signal %s expired while SOL regime was blocking (%dm old) — discarding", pt.symbol, Math.round(signalAgeMs / 60000));
          } else {
            log("SOL regime risk-off — skipping new buy for %s", pt.symbol);
          }
          continue;
        }
        // Cap concurrent open real trades — re-checked each iteration so serial buys respect the cap
        if (currentOpenCount >= MAX_OPEN_REAL && !pt.realTrade) {
          log("Max concurrent trades (%d) reached — skipping %s", MAX_OPEN_REAL, pt.symbol);
          continue;
        }
        // Check on-chain balance first — prevents double-buy after a crash mid-save
        try {
          const existingBalance = await getTokenBalance(pt.mint);
          if (existingBalance > 0) {
            log("Already hold %s on-chain (%s tokens) — recovering trade state", pt.symbol, existingBalance);
            pt.realTrade = { status: "open", tokensReceived: existingBalance, openedAt: now, recoveredFromChain: true };
            stateDirty = true;
            continue;
          }
        } catch (e) {
          log("Balance check failed for %s: %s — proceeding with buy", pt.symbol, e.message);
        }

        // Mark pending_buy first — force-save before any RPC call
        pt.realTrade = { status: "pending_buy", queuedAt: now };
        stateDirty = true;

        try {
          const result = await buyToken(pt.mint, REAL_TRADE_USDC, pt._liquidity || 0);
          pt.realTrade = {
            status:         "open",
            txSig:          result.txSig,
            usdcSpent:      result.usdcSpent,
            tokensReceived: result.tokensReceived,
            actualEntry:    result.actualPrice,
            buyFeeDragPct:  result.feeDragPct,
            openedAt:       now,
          };
          log("Bought %s → tx %s (fee drag ~%s%%)", pt.symbol, result.txSig, (result.feeDragPct || 0).toFixed(1));
          sendDiscordBuy(liveTradeWebhook, pt, result);
        } catch (e) {
          const retryCount = (pt.realTrade?.retryCount || 0) + 1;
          pt.realTrade = { status: "buy_failed", error: e.message, failedAt: now, retryCount };
          if (retryCount >= MAX_BUY_RETRIES) {
            err("Buy abandoned for %s after %d attempts: %s", pt.symbol, retryCount, e.message);
          } else {
            err("Buy failed for %s (attempt %d/%d): %s", pt.symbol, retryCount, MAX_BUY_RETRIES, e.message);
          }
        }
        stateDirty = true;
        await saveIfDirty(true); // save after each buy so state is durable before next iteration
      }

      await saveIfDirty(true);
    }
  }
}

// ── Discord helpers ───────────────────────────────────────────────────────────
function sendDiscordBuy(webhook, pt, result) {
  if (!webhook) return;
  const sym   = pt.symbol || pt.name || pt.mint.slice(0, 8);
  const price = result.actualPrice ? `$${parseFloat(result.actualPrice).toExponential(3)}` : "—";
  fetch(webhook, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ embeds: [{
      title: `💸 LIVE BUY — ${sym}`,
      url: pt.pair_url || undefined,
      color: 0x3b82f6,
      fields: [
        { name: "Mint CA",     value: `\`${pt.mint}\``, inline: false },
        { name: "Entry Price", value: price, inline: true },
        { name: "USDC Spent",  value: `$${result.usdcSpent}`, inline: true },
        { name: "Tx",          value: `[View on Solscan](https://solscan.io/tx/${result.txSig})`, inline: false },
      ],
      footer: { text: "Soloris · Live Trade Opened" },
      timestamp: new Date().toISOString(),
    }]}),
  }).catch(() => {});
}

function sendDiscordPartialExit(webhook, trade, result, level, fraction, gainPct) {
  if (!webhook) return;
  const sym  = trade.symbol || trade.name || trade.mint.slice(0, 8);
  const pct  = (fraction * 100).toFixed(0);
  const label = level === 1 ? "Initials recovered 💰" : "Profit locked 🔒";
  fetch(webhook, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ embeds: [{
      title: `🏦 PARTIAL EXIT — ${sym} (+${gainPct.toFixed(0)}%)`,
      url: trade.pair_url || undefined,
      color: 0xf59e0b,
      description: `**${label}** — sold ${pct}% of position\nRemainder rides on house money.`,
      fields: [
        { name: "Mint CA",      value: `\`${trade.mint}\``, inline: false },
        { name: "USDC Out",     value: `$${result.usdcReceived.toFixed(2)}`, inline: true },
        { name: "Gain at Exit", value: `+${gainPct.toFixed(0)}%`, inline: true },
        { name: "Tx", value: `[View on Solscan](https://solscan.io/tx/${result.txSig})`, inline: false },
      ],
      footer: { text: `Soloris · Partial Exit L${level}` },
      timestamp: new Date().toISOString(),
    }]}),
  }).catch(() => {});
}

function sendDiscordSell(webhook, trade, result) {
  if (!webhook) return;
  const sym    = trade.symbol || trade.name || trade.mint.slice(0, 8);
  // Include partial exit proceeds so P&L is correct after house-money sells
  const partialReceived = (trade.realTrade.partialExits || []).reduce((s, p) => s + (p.usdcReceived || 0), 0);
  const totalReceived   = result.usdcReceived + partialReceived;
  const pnl    = totalReceived - (trade.realTrade.usdcSpent || 0);
  const pnlPct = trade.realTrade.usdcSpent
    ? ((pnl / trade.realTrade.usdcSpent) * 100).toFixed(1) : "?";
  const isWin  = pnl >= 0;
  const reason = trade.closeReason === "tp" ? "TP hit"
    : trade.closeReason === "sl"     ? "SL hit"
    : trade.closeReason === "trail"  ? "Trail stop"
    : trade.closeReason === "zombie" ? "Zombie exit"
    : "Expired";
  fetch(webhook, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ embeds: [{
      title: `${isWin ? "✅" : "❌"} LIVE SELL — ${sym} (${reason})`,
      url: trade.pair_url || undefined,
      color: isWin ? 0x22c55e : 0xef4444,
      fields: [
        { name: "Mint CA",  value: `\`${trade.mint}\``, inline: false },
        { name: "USDC In",  value: `$${(trade.realTrade.usdcSpent || 0).toFixed(2)}`, inline: true },
        { name: "USDC Out", value: `$${totalReceived.toFixed(2)}${partialReceived > 0 ? ` (+$${partialReceived.toFixed(2)} partials)` : ""}`, inline: true },
        { name: "Real P&L", value: `${isWin ? "+" : ""}$${pnl.toFixed(2)} (${isWin ? "+" : ""}${pnlPct}%)`, inline: true },
        { name: "Tx",       value: `[View on Solscan](https://solscan.io/tx/${result.txSig})`, inline: false },
      ],
      footer: { text: "Soloris · Live Trade Closed" },
      timestamp: new Date().toISOString(),
    }]}),
  }).catch(() => {});
}

// ── Daily journal ─────────────────────────────────────────────────────────────
function sendDailyReport(webhook, trades) {
  if (!webhook) return;
  const now   = Date.now();
  const today = new Date().toISOString().slice(0, 10);

  // Include all real trades closed today (closed, dead_token, dust_closed, manual)
  const realStatuses = new Set(["closed", "dead_token", "dust_closed"]);
  const todayTrades  = trades.filter(t => {
    if (t.status === "open") return false;
    const rt = t.realTrade;
    if (!rt || !realStatuses.has(rt.status)) return false;
    const closedAt = rt.closedAt || t.closedAt;
    return closedAt && new Date(closedAt).toISOString().slice(0, 10) === today;
  });

  const openTrades = trades.filter(t => t.status === "open" && t.realTrade?.status === "open");
  const allClosed  = trades.filter(t => t.realTrade && realStatuses.has(t.realTrade.status));

  // P&L helper — includes partial exit proceeds
  function tradePnl(t) {
    const rt       = t.realTrade || {};
    const partials = (rt.partialExits || []).reduce((s, p) => s + (p.usdcReceived || 0), 0);
    const pIn      = rt.usdcSpent      || 0;
    const pOut     = (rt.usdcReceived  || 0) + partials;
    return { pIn, pOut, net: pOut - pIn, partials };
  }

  function holdStr(t) {
    const ms = (t.realTrade?.closedAt || t.closedAt || now) - (t.realTrade?.openedAt || t.openedAt || now);
    if (ms < 0) return "?";
    const m = Math.round(ms / 60000);
    return m >= 60 ? `${Math.floor(m/60)}h ${m%60}m` : `${m}m`;
  }

  function reasonLabel(t) {
    const r  = t.closeReason || "";
    const rs = t.realTrade?.status || "";
    if (rs === "dead_token")  return "💀 Rug";
    if (rs === "dust_closed") return "🧹 Dust";
    if (r  === "trail")       return "🎯 Trail";
    if (r  === "sl")          return "🛑 SL";
    if (r  === "tp")          return "✅ TP";
    if (r  === "expired")     return "⏰ Expired";
    return r || "?";
  }

  let totalIn = 0, totalOut = 0;
  const wins = [], losses = [];
  for (const t of todayTrades) {
    const { pIn, pOut, net } = tradePnl(t);
    if (pIn > 0) { totalIn += pIn; totalOut += pOut; }
    if (net >= 0) wins.push(t); else losses.push(t);
  }
  const netPnl    = totalOut - totalIn;
  const isProfit  = netPnl >= 0;
  const winRate   = todayTrades.length ? Math.round(wins.length / todayTrades.length * 100) : 0;

  // All-time stats
  let atIn = 0, atOut = 0, atWins = 0;
  for (const t of allClosed) {
    const { pIn, pOut, net } = tradePnl(t);
    if (pIn > 0) { atIn += pIn; atOut += pOut; }
    if (net >= 0) atWins++;
  }
  const atNetPnl  = atOut - atIn;
  const atWinRate = allClosed.length ? Math.round(atWins / allClosed.length * 100) : 0;

  // Best/worst today
  const sorted    = [...todayTrades].sort((a, b) => tradePnl(b).net - tradePnl(a).net);
  const bestTrade = sorted[0];
  const worstTrade= sorted[sorted.length - 1];

  // Trade rows — split into wins and losses sections
  function tradeRow(t) {
    const { pIn, pOut, net, partials } = tradePnl(t);
    const pct    = pIn > 0 ? ((net / pIn) * 100).toFixed(1) : "?";
    const icon   = net >= 0 ? "✅" : "❌";
    const link   = t.pair_url ? `[${t.symbol}](${t.pair_url})` : `**${t.symbol}**`;
    const partialNote = partials > 0 ? ` *(+$${partials.toFixed(2)} partials)*` : "";
    return `${icon} ${link} | ${reasonLabel(t)} | ${net >= 0 ? "+" : ""}$${net.toFixed(2)} (${net >= 0 ? "+" : ""}${pct}%)${partialNote} | ⏱ ${holdStr(t)}`;
  }

  const winRows  = wins.map(tradeRow).join("\n")   || "—";
  const lossRows = losses.map(tradeRow).join("\n") || "—";

  // Open trade statuses
  const openRows = openTrades.map(t => {
    const cur    = t.currentPrice && t.entryPrice
      ? ((t.currentPrice / t.entryPrice - 1) * 100).toFixed(1) + "%" : "?";
    const p1     = t.partialExit1Done ? " | 💰 initials out" : "";
    const link   = t.pair_url ? `[${t.symbol}](${t.pair_url})` : t.symbol;
    return `📈 ${link} | ${cur}${p1}`;
  }).join("\n") || "None";

  const embeds = [
    {
      title: `📒 Daily Trade Journal — ${today}`,
      color: isProfit ? 0x22c55e : 0xef4444,
      fields: [
        { name: "📊 Today's Performance",
          value: [
            `**Trades:** ${todayTrades.length}  |  **Wins:** ${wins.length}  |  **Losses:** ${losses.length}  |  **Win Rate:** ${winRate}%`,
            `**Deployed:** $${totalIn.toFixed(2)}  |  **Returned:** $${totalOut.toFixed(2)}  |  **Net P&L:** ${isProfit ? "+" : ""}$${netPnl.toFixed(2)}`,
          ].join("\n"), inline: false },
        { name: "🏆 All-Time Stats",
          value: `**${allClosed.length} trades** | **${atWinRate}% win rate** | **Net: ${atNetPnl >= 0 ? "+" : ""}$${atNetPnl.toFixed(2)}**`,
          inline: false },
      ],
      footer: { text: "Soloris · Daily Journal" },
      timestamp: new Date().toISOString(),
    },
    {
      color: 0x22c55e,
      fields: [
        { name: `✅ Wins (${wins.length})`, value: winRows.slice(0, 1020), inline: false },
      ],
    },
    {
      color: 0xef4444,
      fields: [
        { name: `❌ Losses (${losses.length})`, value: lossRows.slice(0, 1020), inline: false },
      ],
    },
    {
      color: 0x6366f1,
      fields: [
        ...(bestTrade ? [{ name: "🥇 Best Trade", value: tradeRow(bestTrade), inline: false }] : []),
        ...(worstTrade && worstTrade !== bestTrade ? [{ name: "💩 Worst Trade", value: tradeRow(worstTrade), inline: false }] : []),
        { name: `🔓 Currently Open (${openTrades.length})`, value: openRows.slice(0, 1020), inline: false },
      ],
    },
  ];

  fetch(webhook, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ embeds }),
  }).catch(() => {});
}

// ── Price-check loop (fast — 15s, never blocked by buys) ─────────────────────
// Only runs price checks + sells. Buys are in the full tick below.
// This ensures SL/TP fires within 15s even if a buy is in progress.
let priceCheckRunning = false;
async function priceLoop() {
  if (!priceCheckRunning) {
    priceCheckRunning = true;
    try {
      await priceTick();
    } catch (e) {
      err("Price tick failed: %s", e.message);
    } finally {
      priceCheckRunning = false;
    }
  }
  setTimeout(priceLoop, PRICE_TICK_MS);
}

// ── Full loop (30s — buys + signal scan) ─────────────────────────────────────
async function loop() {
  try {
    await tick();
    consecutiveFails = 0;
  } catch (e) {
    consecutiveFails++;
    err("Tick failed (%d/%d): %s", consecutiveFails, MAX_CONSECUTIVE_FAILS, e.message);
    if (consecutiveFails >= MAX_CONSECUTIVE_FAILS) {
      err("Too many consecutive failures — exiting so pm2 can restart cleanly");
      process.exit(1);
    }
  }
  setTimeout(loop, TICK_MS);
}

// ── Boot ──────────────────────────────────────────────────────────────────────
(async () => {
  log("Soloris trade engine starting (tick=%ds)…", TICK_MS / 1000);
  if (!process.env.TRADING_WALLET_PRIVKEY) log("WARN: TRADING_WALLET_PRIVKEY not set — live trading disabled");
  if (!process.env.HELIUS_API_KEY)         log("WARN: HELIUS_API_KEY not set — using public RPC (rate-limited)");
  try {
    await loadState();
  } catch (e) {
    err("Failed to load state from DB (will start fresh): %s", e.message);
  }
  log("First tick starting…");
  loop();         // full tick: buys + scan every 30s
  priceLoop();   // fast tick: price checks + sells every 15s (runs independently)
})();
