"use strict";
require("dotenv").config({ path: ".env" });
const { getRuntimeState } = require("../lib/neon-db");

(async () => {
  const row    = await getRuntimeState("meme-autoscan");
  const trades = row?.state?.paperTrades?.trades || [];

  let totalIn = 0, totalOut = 0, wins = 0, losses = 0, skipped = 0;

  for (const t of trades) {
    const rt = t.realTrade;
    if (!rt || rt.status === "buy_failed") { skipped++; continue; }
    const pIn      = rt.usdcSpent || 0;
    const partials = (rt.partialExits || []).reduce((s, p) => s + (p.usdcReceived || 0), 0);
    const pOut     = (rt.usdcReceived || 0) + partials;
    totalIn  += pIn;
    totalOut += pOut;
    if (pOut >= pIn) wins++; else losses++;
  }

  console.log("=== ALL-TIME REAL TRADE P&L ===");
  console.log(" Wins:          ", wins);
  console.log(" Losses:        ", losses);
  console.log(" Buy-failed/skip:", skipped);
  console.log(" Total in:      $" + totalIn.toFixed(2));
  console.log(" Total out:     $" + totalOut.toFixed(2));
  console.log(" Net P&L:       $" + (totalOut - totalIn).toFixed(2));
  console.log(" ROI:           " + (totalIn > 0 ? (((totalOut - totalIn) / totalIn) * 100).toFixed(1) : "n/a") + "%");
})().catch(e => console.error("Error:", e.message));
