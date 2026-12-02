"use strict";

// ─── Discord Embed Sender ─────────────────────────────────────────────────────
// Builds and POSTs AlphaPulse-branded Discord embeds.

const COLOR_LONG = 0x10b981;   // green
const COLOR_SHORT = 0xef4444;  // red

function formatPrice(value, ticker) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  if (n >= 10000) return n.toLocaleString("en-US", { maximumFractionDigits: 1 });
  if (n >= 100) return n.toFixed(2);
  if (n >= 1) return n.toFixed(4);
  return n.toFixed(6);
}

function formatPct(value, decimals = 3) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  const sign = n >= 0 ? "+" : "";
  return `${sign}${(n * 100).toFixed(decimals)}%`;
}

function formatRaw(value, decimals = 2) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  return n.toFixed(decimals);
}

function utcIst(ts) {
  const d = new Date(ts ?? Date.now());
  const utc = d.toUTCString().replace(" GMT", " UTC");
  const ist = d.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", hour12: false }).replace(",", "");
  return `${utc}  |  ${ist} IST`;
}

function buildEmbed(result, isDryRun) {
  const { ticker, direction, score, gates, levels, orderFlowTag, thesis, metrics } = result;
  const isLong = direction === "LONG";
  const color = isLong ? COLOR_LONG : COLOR_SHORT;
  const dirEmoji = isLong ? "🟢" : "🔴";

  const title = `AlphaPulse | ${direction} ${ticker} (${Math.round(score)}/100)${isDryRun ? " [DRY RUN]" : ""}`;

  const fields = [];

  // Entry / Exit levels
  if (levels) {
    const tk = ticker;
    fields.push({
      name: "📍 Entry Zone",
      value: formatPrice(levels.entry, tk),
      inline: true,
    });
    fields.push({
      name: "🛑 Stop Loss",
      value: formatPrice(levels.stop, tk),
      inline: true,
    });
    fields.push({
      name: `🎯 Target 1 / Target 2  (${formatRaw(levels.rr)}R)`,
      value: `${formatPrice(levels.tp1, tk)}  /  ${formatPrice(levels.tp2, tk)}`,
      inline: false,
    });
  }

  // Order Flow Tag
  fields.push({
    name: "📊 Order Flow",
    value: orderFlowTag ?? "—",
    inline: true,
  });

  // Key Derivatives Metrics
  const metricParts = [
    `Funding: ${formatPct(metrics.fundingRate, 4)}`,
    `OI Δ: ${formatRaw(metrics.oiDeltaPct, 2)}%`,
    `CVD Bias: ${formatRaw(metrics.cvdBias, 3)}`,
    `RVOL: ${metrics.rvol !== null ? formatRaw(metrics.rvol, 2) + "x" : "—"}`,
  ].join("  ·  ");

  fields.push({
    name: "📈 Derivatives Metrics",
    value: metricParts,
    inline: false,
  });

  // Gate Scores
  const gateBreakdown = [
    `Order Flow: **${gates.orderFlow.score}/35**${gates.orderFlow.pass ? " ✅" : " ❌"}`,
    `Structure: **${gates.structure.score}/25**${gates.structure.pass ? " ✅" : " ❌"}`,
    `Macro: **${gates.macro.score}/15**${gates.macro.pass ? " ✅" : " ❌"}`,
    `Risk/Reward: **${gates.risk.score}/15**${gates.risk.pass ? " ✅" : " ❌"}`,
    `Anti-Spam: **${gates.antispam.score}/10** ✅`,
  ].join("  ·  ");

  fields.push({
    name: `🏆 Score Breakdown  (${result.gatesPassing}/5 gates)`,
    value: gateBreakdown,
    inline: false,
  });

  // Thesis
  if (thesis?.length) {
    fields.push({
      name: "💡 Thesis",
      value: thesis.join("\n"),
      inline: false,
    });
  }

  // RSI
  if (metrics.rsi4h !== null && metrics.rsi4h !== undefined) {
    fields.push({
      name: "📉 RSI (4H)",
      value: formatRaw(metrics.rsi4h, 1),
      inline: true,
    });
  }

  if (metrics.basisPct !== undefined) {
    fields.push({
      name: "⚖️ Perp Basis",
      value: `${(metrics.basisPct * 1).toFixed(4)}%`,
      inline: true,
    });
  }

  return {
    title,
    color,
    fields,
    footer: {
      text: `AlphaPulse Perps Engine · 2–14D Swing  |  ${utcIst(Date.now())}`,
    },
    timestamp: new Date().toISOString(),
  };
}

async function sendAlphaEmbed(result, webhookUrl, isDryRun = false) {
  const embed = buildEmbed(result, isDryRun);

  const payload = {
    username: "AlphaPulse",
    embeds: [embed],
    allowed_mentions: { parse: [] },
  };

  if (isDryRun) {
    console.log("\n[DRY RUN] Would send Discord embed:");
    console.log(JSON.stringify(payload, null, 2));
    return { ok: true, dryRun: true };
  }

  const url = webhookUrl ?? process.env.ALPHAPULSE_DISCORD_WEBHOOK;
  if (!url) throw new Error("ALPHAPULSE_DISCORD_WEBHOOK not set");

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Discord webhook failed (${res.status}): ${text.slice(0, 200)}`);
  }

  return { ok: true };
}

/**
 * Send a startup / test embed to verify webhook connectivity.
 */
async function sendTestEmbed(webhookUrl) {
  const testResult = {
    ticker: "BTC",
    direction: "LONG",
    score: 87,
    gatesPassing: 5,
    gates: {
      orderFlow: { score: 30, pass: true },
      structure: { score: 20, pass: true },
      macro: { score: 15, pass: true },
      risk: { score: 12, pass: true },
      antispam: { score: 10, pass: true },
    },
    levels: {
      entry: 98500,
      stop: 95800,
      tp1: 103200,
      tp2: 107500,
      rr: "2.59",
    },
    orderFlowTag: "Spot Absorption",
    thesis: [
      "Bullish sweep of $96,200 · Short-Squeeze Fuel · Extreme negative funding",
      "RSI(4H) 32.4 — oversold · EMA20 retest · BTC constructive · 2.59R setup",
    ],
    metrics: {
      fundingRate: -0.0115,
      oiDeltaPct: 4.2,
      cvdBias: 0.52,
      rvol: 1.87,
      basisPct: -0.04,
      rsi4h: 32.4,
    },
  };

  const embed = buildEmbed(testResult, false);
  embed.title = `[TEST] ${embed.title}`;
  embed.description = "✅ AlphaPulse webhook connectivity verified — this is a sample signal embed.";

  const payload = {
    username: "AlphaPulse",
    embeds: [embed],
    allowed_mentions: { parse: [] },
  };

  const url = webhookUrl ?? process.env.ALPHAPULSE_DISCORD_WEBHOOK;
  if (!url) throw new Error("ALPHAPULSE_DISCORD_WEBHOOK not set");

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Discord test embed failed (${res.status}): ${text.slice(0, 200)}`);
  }

  return { ok: true, embed };
}

module.exports = { sendAlphaEmbed, sendTestEmbed, buildEmbed };
