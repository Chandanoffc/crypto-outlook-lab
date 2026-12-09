"use strict";
const { defaultPaperState, openTrade } = require("./meme-papertrades");
/**
 * meme-autoscan.js
 * Scans Pump.fun fresh graduates for tokens with POST-graduation momentum.
 * Strategy: catch winners in the 5–20 min window after graduation while
 * price is still moving up but hasn't fully pumped yet.
 *
 * Key insight: meme coins diverge immediately on graduation — winners
 * go from $69K → $5M+ within minutes; losers die to near-zero.
 * We need to detect momentum within the first 20 minutes.
 *
 * Called from api/cron-scan.js on each cron tick.
 */

const HELIUS_KEY = process.env.HELIUS_API_KEY || "";
const RPC_URL    = `https://mainnet.helius-rpc.com/?api-key=${HELIUS_KEY}`;

const COOLDOWN_MS     = 12 * 60 * 60 * 1000;  // 12h per token — prevents re-alert within same trading day
const MAX_GRAD_AGE_MS  = 60 * 60 * 1000;       // < 60 min since graduation (wider window for DexScreener indexing lag)
const MAX_TOKEN_AGE_MS = 12 * 60 * 60 * 1000; // hard cap: reject any token pair older than 12h regardless of boost
const MAX_TOKENS      = 100;

// ── Thresholds ─────────────────────────────────────────────
// Calibrated for GRADUATION-FIRST detection: catch tokens the moment they
// hit Raydium, before the pump, not after. Lower thresholds reflect that
// brand-new pairs have minimal liquidity/volume in their first few minutes.
const MIN_MC_USD           = 50_000;    // below graduation floor (~$69K) so we catch at the moment
const MAX_MC_USD           = 3_000_000; // still has room to run
const MIN_LIQUIDITY_USD    = 20_000;    // raised from $10K — $10K pools get destroyed by any significant sell
const MIN_VOL5M_USD        = 3_000;     // raised from $1K — require real 5m conviction, not noise
const MIN_VOL5M_TO_1H_PCT  = 5;         // at graduation 1h vol = bonding curve; 5m vol = first DEX trades
const MIN_PRICE_CHANGE_5M  = 3;         // must be actively rising — flat/dipping 5m = avoid
const MAX_PRICE_CHANGE_5M  = 40;        // reject blow-off tops — >40% in 5m means dump is imminent, not beginning
const MIN_PRICE_CHANGE_1H  = 0;         // require positive 1h trend
const MAX_PRICE_CHANGE_1H  = 80;        // reject tokens already up >80% in 1h — allows 30-min-old graduates (normal pump) while blocking extreme 3x+ runs
const MIN_AGE_MS           = 30 * 60 * 1000;  // token pair must be ≥30 min old on DEX (universal floor)
const MAX_BOOST_AGE_MS     = 2 * 60 * 60 * 1000; // boosted tokens: reject if pair older than 2h (old rug with marketing)
const MIN_BUY_RATIO_5M     = 0.65;      // raised from 0.60 — stronger buy conviction requirement
const MIN_BUYS_5M          = 75;        // raised from 50 — more buy transactions = more conviction
const MIN_HOLDERS          = 750;       // raised from 500 — stronger community requirement
const MAX_TOP10_PCT        = 22;        // tight concentration — >22% top-10 is likely bundled/insider-heavy
const MIN_SCORE_PCT        = 80;        // raised from 72 — only high-conviction signals

// ── Trending narrative keywords ────────────────────────────
// Tokens whose name/symbol matches current viral topics run much harder.
// Scan also flags these as a bonus signal.
const NARRATIVE_KEYWORDS = [
  "trump","maga","pepe","doge","shib","elon","musk","ai","gpt","agi","bitcoin","btc","sol",
  "gta","beast","pump","frog","cat","dog","baby","chad","moon","ape","wojak","npc",
  "based","gigachad","sigma","rekt","gem","100x","1000x","bonk",
];

// ── Sources ────────────────────────────────────────────────

// DexScreener paid boost signal — tokens being actively marketed.
// Boost = dev paid DexScreener for promotion = marketing campaign live = attention incoming.
// No age requirement: a boosted token can be any age, but the boost itself is fresh signal.
async function fetchBoostedTokens() {
  try {
    const ctrl = new AbortController(); const tid = setTimeout(() => ctrl.abort(), 8000);
    const r = await fetch("https://api.dexscreener.com/token-boosts/top/v1", { headers: { "Accept": "application/json" }, signal: ctrl.signal });
    if (!r.ok) { clearTimeout(tid); return []; }
    const data = await r.json();
    clearTimeout(tid);
    const items = Array.isArray(data) ? data : [];
    return items
      .filter(t => t.chainId === "solana" && t.tokenAddress)
      .map(t => ({
        mint:     t.tokenAddress,
        name:     "",
        symbol:   "",
        _source:  "dexscreener_boost",
        _boostAmt: t.amount || 0,
      }));
  } catch { return []; }
}

async function fetchLatestBoostedTokens() {
  try {
    const ctrl = new AbortController(); const tid = setTimeout(() => ctrl.abort(), 8000);
    const r = await fetch("https://api.dexscreener.com/token-boosts/latest/v1", { headers: { "Accept": "application/json" }, signal: ctrl.signal });
    if (!r.ok) { clearTimeout(tid); return []; }
    const data = await r.json();
    clearTimeout(tid);
    const items = Array.isArray(data) ? data : [];
    return items
      .filter(t => t.chainId === "solana" && t.tokenAddress)
      .map(t => ({ mint: t.tokenAddress, name: "", symbol: "", _source: "dexscreener_boost_latest" }));
  } catch { return []; }
}

// pump.fun frontend API is Cloudflare-protected and unreachable from serverless.
// Discovery relies on DexScreener profiles + top boosts + latest boosts (3 feeds, ~80 unique mints).

// ── DexScreener-native discovery: catches graduates from ANY Solana launchpad
// (Meteora DBC, StonkFun, LetsBonk, Bonk.fun, etc.) without needing launchpad-specific APIs.
async function fetchNewSolanaTokenProfiles() {
  try {
    const ctrl = new AbortController(); const tid = setTimeout(() => ctrl.abort(), 8000);
    const r = await fetch("https://api.dexscreener.com/token-profiles/latest/v1", { headers: { "Accept": "application/json" }, signal: ctrl.signal });
    if (!r.ok) { clearTimeout(tid); return []; }
    const data = await r.json();
    clearTimeout(tid);
    const items = Array.isArray(data) ? data : [];
    // Return only Solana tokens (as synthetic graduate objects matching Pump.fun shape)
    return items
      .filter(t => t.chainId === "solana" && t.tokenAddress)
      .map(t => ({
        mint:        t.tokenAddress,
        name:        t.header || "",
        symbol:      "",
        description: t.description || "",
        socials:     (t.links || []).map(l => ({ type: (l.type || "").toLowerCase(), url: l.url || "" })).filter(l => l.url),
        _source:     "dexscreener",
      }));
  } catch { return []; }
}

async function fetchDexPairs(mints) {
  if (!mints.length) return {};
  const chunks = [];
  for (let i = 0; i < mints.length; i += 30) chunks.push(mints.slice(i, i + 30));
  const map = {};
  for (const chunk of chunks) {
    try {
      const ctrl2 = new AbortController(); const tid2 = setTimeout(() => ctrl2.abort(), 8000);
      const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${chunk.join(",")}`, { signal: ctrl2.signal });
      const d = await r.json();
      clearTimeout(tid2);
      for (const pair of (d.pairs || [])) {
        if (pair.chainId !== "solana") continue;
        const mint = pair.baseToken?.address;
        if (!mint) continue;
        // Keep highest-liquidity pair per token; merge socials from pair info
        if (!map[mint] || (pair.liquidity?.usd || 0) > (map[mint].liquidity?.usd || 0)) {
          map[mint] = pair;
          // Attach social links from pair metadata for use in conviction scoring
          map[mint]._socials  = (pair.info?.socials  || []).map(s => ({ type: (s.type || "").toLowerCase(), url: s.url || "" })).filter(s => s.url);
          map[mint]._websites = (pair.info?.websites || []).map(w => ({ label: w.label || "", url: w.url || "" })).filter(w => w.url);
        }
      }
    } catch { /* continue */ }
  }
  return map;
}

async function rpcCall(method, params) {
  const ctrl = new AbortController(); const tid = setTimeout(() => ctrl.abort(), 8000);
  const r = await fetch(RPC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: "1", method, params }),
    signal: ctrl.signal,
  });
  clearTimeout(tid);
  const d = await r.json();
  if (d.error) throw new Error(`RPC ${method}: ${d.error.message}`);
  return d.result;
}

// ── RugCheck bundle/insider detection ────────────────────
// Free API — no key needed. Returns graphInsidersDetected + insiderNetworks.
// insiderNetworks = groups of wallets connected via transfer patterns (real bundle detection).

async function fetchRugCheck(mint) {
  try {
    const ctrl = new AbortController(); const tid = setTimeout(() => ctrl.abort(), 8000);
    const r = await fetch(`https://api.rugcheck.xyz/v1/tokens/${mint}/report`, { headers: { "Accept": "application/json" }, signal: ctrl.signal });
    clearTimeout(tid);
    if (!r.ok) return null;
    const d = await r.json();

    const insiderCount   = d.graphInsidersDetected || 0;
    const networks       = d.insiderNetworks || [];

    // Largest insider network by wallet count
    const biggestNetwork = networks.reduce((best, n) => n.size > (best?.size || 0) ? n : best, null);

    // Total supply held by insider networks (sum across all networks)
    const totalSupply = d.token?.supply || d.markets?.[0]?.mintBAccount?.supply || 0;
    const insiderTokens = networks.reduce((s, n) => s + (n.tokenAmount || 0), 0);
    const insider_pct = totalSupply > 0 ? (insiderTokens / totalSupply) * 100 : null;

    // RugCheck risk flags (e.g. "High holder concentration", "Mint authority enabled")
    const risk_names = (d.risks || []).map(r => r.name);
    const lp_locked_pct = d.markets?.[0]?.lp?.lpLockedPct ?? null;

    return {
      insider_count:    insiderCount,
      insider_networks: networks.length,
      biggest_network:  biggestNetwork?.size || 0,
      insider_pct,
      risk_names,
      lp_locked_pct,
    };
  } catch { return null; }
}

async function fetchHeliusData(mint) {
  if (!HELIUS_KEY) return null;
  try {
    const [asset, largestAccounts, supplyResult] = await Promise.all([
      fetch(RPC_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: "1", method: "getAsset", params: { id: mint } }),
      }).then(r => r.json()).then(d => d.result || null).catch(() => null),
      rpcCall("getTokenLargestAccounts", [mint, { commitment: "confirmed" }]).catch(() => null),
      rpcCall("getTokenSupply", [mint, { commitment: "confirmed" }]).catch(() => null),
    ]);

    const tokenInfo = asset?.token_info || {};
    const mint_authority_revoked   = !tokenInfo.mint_authority;
    const freeze_authority_revoked = !tokenInfo.freeze_authority;

    const BURN = new Set([
      "1nc1nerator11111111111111111111111111111111",
      "11111111111111111111111111111111",
      "burnAddressXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
    ]);
    const accounts = (largestAccounts?.value || []).filter(a => !BURN.has(a.address));
    const totalSupply = parseFloat(supplyResult?.value?.uiAmount || 0);
    const top10Sum = accounts.slice(0, 10).reduce((s, a) => s + parseFloat(a.uiAmount || 0), 0);
    const top10_holder_pct = totalSupply > 0 ? (top10Sum / totalSupply) * 100 : null;
    const unique_holders   = accounts.length;

        // crude concentration fallback — real bundle check now done via RugCheck
    const top3Sum = accounts.slice(0, 3).reduce((s, a) => s + parseFloat(a.uiAmount || 0), 0);
    const top3_pct = totalSupply > 0 ? (top3Sum / totalSupply) * 100 : null;
    const likely_bundled = top3_pct != null && top3_pct > 50;

    const name   = asset?.content?.metadata?.name   || tokenInfo.symbol || "";
    const symbol = asset?.content?.metadata?.symbol || tokenInfo.symbol || "";

    return {
      name, symbol,
      mint_authority_revoked,
      freeze_authority_revoked,
      top10_holder_pct,
      unique_holders,
      likely_bundled,
    };
  } catch { return null; }
}

// ── Narrative detection ───────────────────────────────────

function detectNarrative(name, symbol, description = "") {
  const lower = `${name} ${symbol} ${description}`.toLowerCase();
  const matches = NARRATIVE_KEYWORDS.filter(k => lower.includes(k));
  return matches.length > 0 ? matches.slice(0, 3) : [];
}

// ── Time-of-day score bonus ───────────────────────────────
// Memes run harder during US/EU active hours (UTC 13:00–00:00)

function timeBonus() {
  const h = new Date().getUTCHours();
  if (h >= 13 && h <= 23) return 0.1;   // US/EU prime time
  if (h >= 8  && h <= 12) return 0.05;  // EU morning
  return 0;
}

// ── Scoring ───────────────────────────────────────────────

function scoreContractSafety(mint_revoked, freeze_revoked) {
  if (mint_revoked && freeze_revoked) return 2;
  if (!mint_revoked) return 0;
  return 1;
}

// Thresholds for RugCheck insider network detection
const MAX_INSIDER_COUNT   = 15;   // > 15 connected insider wallets = likely bundle
const MAX_INSIDER_PCT     = 20;   // insider wallets holding > 20% of supply = dangerous
const MAX_BIGGEST_NETWORK = 10;   // single coordinated network of > 10 wallets = skip

function scoreDistribution(top10, rug) {
  // Prefer RugCheck's graph-based insider detection over simple holder concentration
  if (rug) {
    if (rug.insider_count > MAX_INSIDER_COUNT)    return 0; // coordinated bundle detected
    if (rug.biggest_network > MAX_BIGGEST_NETWORK) return 0;
    if (rug.insider_pct != null && rug.insider_pct > MAX_INSIDER_PCT) return 0;
    if (rug.insider_count === 0 && (top10 == null || top10 < 20)) return 2;
    if (rug.insider_count <= 5) return 2;
    return 1;
  }
  // Fallback to holder concentration if RugCheck unavailable
  if (top10 == null) return null;
  if (top10 > MAX_TOP10_PCT) return 0;
  if (top10 < 20) return 2;
  return 1;
}

function scoreMomentum(priceChange5m, vol5m, vol1h) {
  // 5-min momentum is the most predictive signal
  const pct5m = priceChange5m || 0;
  const vol5mRatio = vol1h > 0 ? (vol5m / vol1h) * 100 : 0;

  // Hard reject only on significant dumps (already past the peak and selling hard)
  if (pct5m <= MIN_PRICE_CHANGE_5M) return 0;
  // Flat/slight negative at graduation = neutral, not a reject
  if (pct5m <= 0) return null;
  if (pct5m >= 20 && vol5mRatio >= 40) return 2; // strong momentum
  if (pct5m >= 5  && vol5mRatio >= 20) return 1;
  return null;
}

function computeScore({ mint_authority_revoked, freeze_authority_revoked, top10_holder_pct, rug, priceChange5m, vol5m, vol1h }) {
  const subs = {
    contract_safety: scoreContractSafety(mint_authority_revoked, freeze_authority_revoked),
    distribution:    scoreDistribution(top10_holder_pct, rug),
    momentum_5m:     scoreMomentum(priceChange5m, vol5m, vol1h),
  };
  const nonNull = Object.values(subs).filter(v => v !== null);
  let composite = nonNull.length ? nonNull.reduce((s, v) => s + v, 0) / (2 * nonNull.length) : null;
  if (composite != null) composite = Math.min(1, composite + timeBonus());

  const forced_high_risk = subs.distribution === 0 || subs.momentum_5m === 0;
  return { sub_scores: subs, composite_score: composite, forced_high_risk };
}

// ── Pre-filter by momentum metrics ───────────────────────

function qualifies(pair, helius, rug) {
  const liq       = pair.liquidity?.usd  || 0;
  const mc        = pair.fdv             || 0;
  const vol5m     = pair.volume?.m5      || 0;
  const vol1h     = pair.volume?.h1      || 0;
  const price5m   = pair.priceChange?.m5 || 0;
  const price1h   = pair.priceChange?.h1 ?? null;
  const pairAgeMs = pair.pairCreatedAt ? (Date.now() - pair.pairCreatedAt) : null;
  const buys5m    = pair.txns?.m5?.buys  ?? null;
  const sells5m   = pair.txns?.m5?.sells ?? null;
  const holders   = pair.info?.holders   ?? null;

  // Require both on-chain data sources — do not guess when APIs fail
  if (!helius) return false;
  if (!rug)    return false;

  if (liq < MIN_LIQUIDITY_USD) return false;
  if (mc < MIN_MC_USD)         return false;
  if (mc > MAX_MC_USD && mc !== 0) return false;
  if (vol5m < MIN_VOL5M_USD)   return false;
  if (price5m <= MIN_PRICE_CHANGE_5M) return false;                         // require positive 5m
  if (price5m > MAX_PRICE_CHANGE_5M)  return false;                         // reject blow-off tops — >40% 5m = already peaked
  if (price1h !== null && price1h <= MIN_PRICE_CHANGE_1H) return false;     // require positive 1h trend
  if (price1h !== null && price1h > MAX_PRICE_CHANGE_1H)  return false;     // reject tokens that already ran >100% in 1h
  if (buys5m !== null && buys5m < MIN_BUYS_5M) return false;                // require real buy conviction
  if (buys5m !== null && sells5m !== null) {                                 // require ≥65% buys — blocks insider distribution
    const total = buys5m + sells5m;
    if (total > 0 && buys5m / total < MIN_BUY_RATIO_5M) return false;
  }
  if (holders !== null && holders < MIN_HOLDERS) return false;               // thin holder base = easy rug
  if (pairAgeMs !== null && pairAgeMs < MIN_AGE_MS) return false;           // skip tokens < 30 min old
  // Vol ratio: higher-MC tokens have more 1h history so ratio is naturally lower — scale threshold down.
  // <$300K: need 5% (fresh grad); $300K-$1M: 2%; >$1M: skip ratio check entirely (already proven liquidity).
  if (vol1h > 0) {
    const ratio = (vol5m / vol1h) * 100;
    const minRatio = mc > 1_000_000 ? 0 : mc > 300_000 ? 2 : MIN_VOL5M_TO_1H_PCT;
    if (ratio < minRatio) return false;
  }

  // On-chain safety (helius always present now)
  if (helius.likely_bundled)                                                      return false;
  if (helius.top10_holder_pct != null && helius.top10_holder_pct > MAX_TOP10_PCT) return false;
  if (!helius.mint_authority_revoked)                                             return false;
  if (!helius.freeze_authority_revoked)                                           return false;

  // RugCheck graph-based bundle filter (rug always present now)
  if (rug.insider_count    > MAX_INSIDER_COUNT)    return false;
  if (rug.biggest_network  > MAX_BIGGEST_NETWORK)  return false;
  if (rug.insider_pct != null && rug.insider_pct > MAX_INSIDER_PCT) return false;
  // Require confirmed LP lock — null = unknown = unacceptable risk
  if (rug.lp_locked_pct == null || rug.lp_locked_pct < 80) return false;

  return true;
}

// ── Conviction rating (0–10) ──────────────────────────────
// Five dimensions, each worth 0–2 points:
//   1. Momentum    — 5m price change + buy ratio
//   2. Volume      — 5m vol absolute + vs 1h history
//   3. Safety      — clean insiders, LP locked, authorities revoked
//   4. Market cap  — sweet spot $100K–$500K (room to run, not already peaked)
//   5. Narrative   — trending keyword match adds a multiplier
// Final score = sum capped at 10 and expressed as X/10.

function convictionRating(token) {
  let pts = 0;
  const reasons = [];   // positive highlights
  const warnings = [];  // notable risks

  // 1. Momentum (0–2)
  const p5m = token.price_change_5m || 0;
  const buysTotal = null; // not stored; use sub_scores as proxy
  if (p5m >= 20)      { pts += 2; reasons.push(`Strong 5m momentum (+${p5m.toFixed(0)}%)`); }
  else if (p5m >= 10) { pts += 1.5; reasons.push(`Good 5m momentum (+${p5m.toFixed(0)}%)`); }
  else if (p5m >= 3)  { pts += 1;   reasons.push(`Positive 5m momentum (+${p5m.toFixed(0)}%)`); }

  // 2. Volume (0–2)
  const vol5m = token.vol_5m_usd || 0;
  const vol5mRatio = token.vol_5m_to_1h_pct || 0;
  if (vol5m >= 20_000 && vol5mRatio >= 25)      { pts += 2; reasons.push(`Heavy 5m volume ($${Math.round(vol5m/1000)}K, ${vol5mRatio.toFixed(0)}% of 1h)`); }
  else if (vol5m >= 8_000 && vol5mRatio >= 10)  { pts += 1.5; reasons.push(`Strong 5m volume ($${Math.round(vol5m/1000)}K)`); }
  else if (vol5m >= 3_000)                       { pts += 1;   reasons.push(`Adequate 5m volume ($${Math.round(vol5m/1000)}K)`); }

  // 3. Safety (0–2) — clean bundle check is worth most
  const insiders = token.insider_count ?? 0;
  const lpLocked = token.lp_locked_pct ?? 0;
  if (insiders === 0 && lpLocked >= 95) { pts += 2; reasons.push("No insiders detected, LP fully locked"); }
  else if (insiders <= 3 && lpLocked >= 80) { pts += 1.5; reasons.push(`${insiders === 0 ? "No insiders" : insiders + " insiders"}, LP ${lpLocked.toFixed(0)}% locked`); }
  else if (insiders <= 8) { pts += 1; }
  if (insiders > 8) warnings.push(`${insiders} insider wallets detected`);
  if (lpLocked < 90 && lpLocked > 0) warnings.push(`LP only ${lpLocked.toFixed(0)}% locked`);

  // 4. Market cap sweet spot (0–2) — $100K–$500K = early enough, proven enough
  const mc = token.detected_mc || 0;
  if (mc >= 100_000 && mc <= 300_000)      { pts += 2; reasons.push(`MC in sweet spot ($${Math.round(mc/1000)}K)`); }
  else if (mc >= 80_000 && mc <= 500_000)  { pts += 1.5; reasons.push(`MC good for entry ($${Math.round(mc/1000)}K)`); }
  else if (mc > 500_000 && mc <= 1_000_000){ pts += 1; warnings.push(`MC already $${Math.round(mc/1000)}K — late entry risk`); }
  else if (mc < 80_000)                    { pts += 0.5; warnings.push(`MC low ($${Math.round(mc/1000)}K) — thin`); }

  // 5. Narrative keyword bonus (0–1)
  if (token.narrative?.length) { pts += 1; reasons.push(`Narrative match: ${token.narrative.join(", ")}`); }

  // 6. Social presence (0–1) — dev built community infrastructure = more legit + more eyes
  const socials = token.socials || [];
  const hasTwitter  = socials.some(s => s.type === "twitter"  || s.type === "x");
  const hasTelegram = socials.some(s => s.type === "telegram");
  const hasWebsite  = socials.some(s => s.type === "website") || (token.websites || []).length > 0;
  if (hasTwitter && hasTelegram) {
    pts += 1;
    reasons.push("Twitter + Telegram community active");
  } else if (hasTwitter || hasTelegram) {
    pts += 0.5;
    reasons.push(`${hasTwitter ? "Twitter" : "Telegram"} community link present`);
  }
  if (hasWebsite && !hasTwitter && !hasTelegram) {
    pts += 0.25; // website alone is weak signal
  }

  // Boost source bonus (+0.5)
  if (token.source === "dexscreener_boost" || token.source === "dexscreener_boost_latest") {
    pts += 0.5;
    reasons.push("Active DexScreener marketing boost");
  }

  const rating = Math.min(10, Math.round(pts * 10) / 10);

  // Build detection method summary
  const how = token.source === "dexscreener_boost" || token.source === "dexscreener_boost_latest"
    ? `Detected via DexScreener boost feed — dev is actively spending on marketing. `
    : `Detected via DexScreener token profile feed — fresh graduate from pump.fun/launchpad. `;
  const ageStr = token.age_minutes != null ? `Token is ${token.age_minutes}m old on DEX. ` : "";
  const entryNote = `Entered because it passed all safety filters (LP locked, clean insiders, authorities revoked) with positive 5m momentum.`;
  const socialStr = (hasTwitter || hasTelegram)
    ? ` Community infrastructure: ${[hasTwitter && "Twitter", hasTelegram && "Telegram", hasWebsite && "Website"].filter(Boolean).join(" + ")}.`
    : "";
  const descStr = token.description ? ` Description: "${token.description.slice(0, 120)}${token.description.length > 120 ? "…" : ""}"` : "";

  const summary = how + ageStr + entryNote + socialStr + descStr;

  return { rating, reasons, warnings, summary };
}

// ── Discord alert ─────────────────────────────────────────

async function sendAlert(webhook, token) {
  if (!webhook) return;
  const score = token.composite_score;

  const { rating, reasons, warnings, summary: detectionSummary } = convictionRating(token);

  // Color driven by conviction rating
  const color = rating >= 7.5 ? 0x22c55e   // green  — high conviction
    : rating >= 5   ? 0xf59e0b             // amber  — moderate
    : 0xef4444;                             // red    — low (should rarely pass filters)

  const ratingBar = (() => {
    const filled = Math.round(rating);
    return "🟩".repeat(filled) + "⬜".repeat(10 - filled) + `  **${rating}/10**`;
  })();

  const sym    = token.symbol || token.name || token.mint.slice(0, 8);
  const liq    = token.liquidity_usd ? `$${Number(token.liquidity_usd).toLocaleString()}` : "—";
  const vol5m  = token.vol_5m_usd    ? `$${Number(token.vol_5m_usd).toLocaleString()}`   : "—";
  const vol1h  = token.vol_h1_usd    ? `$${Number(token.vol_h1_usd).toLocaleString()}`   : "—";
  const mc     = token.detected_mc   ? `$${Number(token.detected_mc).toLocaleString()}`  : "—";
  const price  = token.price_usd     ? `$${parseFloat(token.price_usd).toExponential(3)}`  : "—";
  const age    = token.age_minutes   != null ? `${token.age_minutes}m` : "—";
  const top10  = token.top10_holder_pct != null ? `${token.top10_holder_pct.toFixed(1)}%` : "—";
  const p5m    = token.price_change_5m  != null ? `${token.price_change_5m > 0 ? "+" : ""}${token.price_change_5m.toFixed(1)}%` : "—";
  const vol5mRatio = token.vol_5m_to_1h_pct != null ? `${token.vol_5m_to_1h_pct.toFixed(0)}% of 1h` : "—";
  const scoreStr = score != null ? `${Math.round(score * 100)}%` : "—";

  let bundleStr = "—";
  if (token.insider_count != null) {
    if (token.insider_count === 0) bundleStr = "✅ Clean (0 insiders)";
    else if (token.insider_count <= 5) bundleStr = `🟡 ${token.insider_count} insider wallets`;
    else bundleStr = `🔴 ${token.insider_count} insider wallets (${token.insider_networks} groups)`;
    if (token.insider_pct != null) bundleStr += ` · ${token.insider_pct.toFixed(1)}% supply`;
  } else {
    bundleStr = token.likely_bundled ? "⚠️ Concentrated (no graph data)" : "✅ Clean";
  }
  const lpStr      = token.lp_locked_pct != null ? `${token.lp_locked_pct.toFixed(1)}% locked` : "—";
  const narrativeKeywords = token.narrative?.length ? `🎯 ${token.narrative.join(", ")}` : null;
  const socialLinks = (token.socials || []).map(s => {
    const icon = s.type === "twitter" || s.type === "x" ? "🐦" : s.type === "telegram" ? "✈️" : "🌐";
    return `${icon} [${s.type}](${s.url})`;
  }).join("  ");
  const websiteLinks = (token.websites || []).map(w => `🌐 [${w.label || "website"}](${w.url})`).join("  ");
  const allLinks = [socialLinks, websiteLinks].filter(Boolean).join("  ");
  const narrative = [narrativeKeywords, allLinks].filter(Boolean).join("\n") || "—";
  const subRows    = Object.entries(token.sub_scores || {})
    .map(([k, v]) => `${k.replace(/_/g, " ")}: ${v === null ? "—" : v === 0 ? "🔴 0" : v === 1 ? "🟡 1" : "🟢 2"}`)
    .join("\n");

  const positives = reasons.length ? reasons.map(r => `✅ ${r}`).join("\n") : "—";
  const risksStr  = warnings.length ? warnings.map(w => `⚠️ ${w}`).join("\n") : "✅ No flags";

  await fetch(webhook, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      embeds: [{
        title: `🚀 ${sym} — Signal Detected`,
        url: token.pair_url || undefined,
        color,
        description: detectionSummary,
        fields: [
          { name: "Conviction Rating",  value: ratingBar,             inline: false },
          { name: "Why This Trade",     value: positives,             inline: false },
          { name: "Risk Flags",         value: risksStr,              inline: false },
          { name: "Mint CA",            value: `\`${token.mint}\``,   inline: false },
          { name: "Score",              value: scoreStr,              inline: true },
          { name: "Price",              value: price,                 inline: true },
          { name: "MC at Detection",    value: mc,                    inline: true },
          { name: "Age",                value: age,                   inline: true },
          { name: "Liquidity",          value: liq,                   inline: true },
          { name: "5m Price Change",    value: p5m,                   inline: true },
          { name: "Vol 5m",             value: vol5m,                 inline: true },
          { name: "Vol 5m of 1h",       value: vol5mRatio,            inline: true },
          { name: "Vol 1h",             value: vol1h,                 inline: true },
          { name: "Top 10 %",           value: top10,                 inline: true },
          { name: "Bundle/Insiders",    value: bundleStr,             inline: false },
          { name: "LP Locked",          value: lpStr,                 inline: true },
          { name: "Narrative",          value: narrative,             inline: true },
          { name: "Sub-scores",         value: subRows,               inline: false },
        ],
        footer: { text: "Soloris · MemeScreener Auto-Scan" },
        timestamp: new Date().toISOString(),
      }],
    }),
  });
}

// ── Main scan ─────────────────────────────────────────────

function defaultState() { return { alerts: {}, tokens: [], lastScan: 0, paperTrades: defaultPaperState() }; }

async function runMemeAutoScan(state, { webhook } = {}) {
  const now = Date.now();
  const summary = { checked: 0, has_pair: 0, age_pass: 0, prefilter: 0, qualified: 0, alerted: 0, errors: [], newTrades: [] };

  // 1. Fetch all 3 DexScreener feeds in parallel for maximum coverage (~80 unique Solana mints)
  const [dexTokens, boostedTokens, latestBoosted] = await Promise.all([
    fetchNewSolanaTokenProfiles(),   // /token-profiles/latest/v1  — newest listed
    fetchBoostedTokens(),            // /token-boosts/top/v1       — most boost spend
    fetchLatestBoostedTokens(),      // /token-boosts/latest/v1    — most recently boosted
  ]);

  // Merge, de-duplicate; profiles take priority, then top-boost, then latest-boost
  const gradMap = new Map();
  for (const g of latestBoosted) gradMap.set(g.mint, g);
  for (const g of boostedTokens) gradMap.set(g.mint, g);
  for (const g of dexTokens)     gradMap.set(g.mint, g);
  const graduates = [...gradMap.values()];

  // All 3 DexScreener sources are freshness signals — skip the DEX age check for all of them.
  const boostMintSet = new Set([...boostedTokens, ...latestBoosted].map(t => t.mint));
  const dexMintSet   = new Set(dexTokens.map(t => t.mint));
  if (!graduates.length) return summary;

  const mints = graduates.map(g => g.mint);
  summary.checked = mints.length;

  // 2. Get DexScreener pairs — includes 5m price change and volume
  const pairMap = await fetchDexPairs(mints);

  // 3. Pre-filter by momentum (fast, no Helius call needed yet)
  // Use pairCreatedAt from DexScreener as the real graduation timestamp — not pump.fun's
  // created_timestamp, which is when the token was born (could be hours before graduation).
  const candidates = mints.filter(mint => {
    const pair = pairMap[mint];
    if (!pair) return false;
    summary.has_pair++;
    const liq         = pair.liquidity?.usd  || 0;
    const mc          = pair.fdv             || 0;
    const vol5m       = pair.volume?.m5      || 0;
    const vol1h       = pair.volume?.h1      || 0;
    const p5m         = pair.priceChange?.m5 || 0;
    const pairCreated = pair.pairCreatedAt   || 0;
    const ageOnDex    = pairCreated ? now - pairCreated : Infinity;

    // DexScreener profile + boost tokens skip the MIN_AGE_MS check — their presence is a freshness signal.
    // However boosted tokens must be < 2h old — older boosted tokens are often old rugs being marketed.
    const isBoost   = boostMintSet.has(mint);
    const isDex     = dexMintSet.has(mint);
    // Hard cap: nothing older than 12h enters regardless of boost/dex status
    if (ageOnDex > MAX_TOKEN_AGE_MS) return false;
    // Universal floor: nothing younger than 30 min regardless of source — no price history to evaluate
    if (pairCreated && ageOnDex < MIN_AGE_MS) return false;
    const passesAge = (isBoost && ageOnDex <= MAX_BOOST_AGE_MS) || isDex || ageOnDex <= MAX_GRAD_AGE_MS;
    if (passesAge) summary.age_pass++;

    // vol1h=0 means brand-new pair with no 1h history — skip the ratio check to avoid false block,
    // but require at least MIN_VOL5M_USD of 5m activity (already checked below).
    const volRatioPasses = vol1h === 0 ? vol5m >= MIN_VOL5M_USD * 2 : (vol5m / vol1h) * 100 >= MIN_VOL5M_TO_1H_PCT;

    const passes = (
      passesAge &&
      liq   >= MIN_LIQUIDITY_USD &&
      mc    >= MIN_MC_USD &&
      (mc === 0 || mc <= MAX_MC_USD) &&
      vol5m >= MIN_VOL5M_USD &&
      p5m   > MIN_PRICE_CHANGE_5M &&
      volRatioPasses
    );
    if (passes) summary.prefilter++;
    return passes;
  });

  if (!candidates.length) return summary;

  // 4. Fetch Helius + RugCheck in parallel batches of 5
  const BATCH = 5;
  for (let i = 0; i < candidates.length; i += BATCH) {
    const batch = candidates.slice(i, i + BATCH);
    const [heliusResults, rugResults] = await Promise.all([
      Promise.all(batch.map(m => fetchHeliusData(m))),
      Promise.all(batch.map(m => fetchRugCheck(m))),
    ]);

    for (let j = 0; j < batch.length; j++) {
      const mint   = batch[j];
      const helius = heliusResults[j];
      const rug    = rugResults[j];
      const pair   = pairMap[mint];
      const grad   = graduates.find(g => g.mint === mint);

      if (!qualifies(pair, helius, rug)) continue;

      const vol5m  = pair.volume?.m5      || 0;
      const vol1h  = pair.volume?.h1      || 0;
      const liq    = pair.liquidity?.usd  || 0;
      const p5m    = pair.priceChange?.m5 || 0;
      const mc     = pair.fdv             || 0;

      const vol5mTo1hPct = vol1h > 0 ? (vol5m / vol1h) * 100 : null;
      // Age since graduation (DEX pair creation), not since pump.fun token birth
      const ageMs = pair.pairCreatedAt ? now - pair.pairCreatedAt : null;

      const scoreData = {
        mint_authority_revoked:   helius?.mint_authority_revoked   ?? true,
        freeze_authority_revoked: helius?.freeze_authority_revoked ?? true,
        top10_holder_pct:         helius?.top10_holder_pct         ?? null,
        rug,
        priceChange5m:            p5m,
        vol5m,
        vol1h,
      };
      const { sub_scores, composite_score, forced_high_risk } = computeScore(scoreData);

      if (forced_high_risk) continue;
      if (composite_score != null && composite_score * 100 < MIN_SCORE_PCT) continue;

      summary.qualified++;

      // Cooldown check — two independent guards:
      // 1. alerts map (12h cooldown, persisted in state)
      // 2. open paper trades for this mint (catches alerts-map miss)
      const lastAlerted = state.alerts?.[mint] || 0;
      if (now - lastAlerted < COOLDOWN_MS) continue;
      // Block re-entry on any mint already traded (open OR closed) — prevents
      // re-buying a rugged token that re-lists, or double-buying on same signal
      const alreadyTraded = (state.paperTrades?.trades || []).some(
        t => t.mint === mint
      );
      if (alreadyTraded) continue;

      const detectedPrice = pair.priceUsd ? parseFloat(pair.priceUsd) : null;

      const token = {
        id:             `${mint}_${now}`,
        mint,
        name:           helius?.name   || pair.baseToken?.name   || grad?.name   || mint.slice(0, 8),
        symbol:         helius?.symbol || pair.baseToken?.symbol || grad?.symbol || "?",
        source:         grad?._source || "pumpfun",
        price_usd:      detectedPrice,
        detected_price: detectedPrice,
        detected_mc:    mc || null,
        liquidity_usd:  liq,
        vol_5m_usd:     vol5m,
        vol_h1_usd:     vol1h,
        vol_5m_to_1h_pct: vol5mTo1hPct,
        price_change_5m: p5m,
        fdv_usd:        mc || null,
        age_minutes:    ageMs != null ? Math.floor(ageMs / 60000) : null,
        top10_holder_pct: helius?.top10_holder_pct ?? null,
        unique_holders:   helius?.unique_holders ?? null,
        likely_bundled:   helius?.likely_bundled ?? false,
        insider_count:    rug?.insider_count    ?? null,
        insider_networks: rug?.insider_networks ?? null,
        insider_pct:      rug?.insider_pct      ?? null,
        lp_locked_pct:    rug?.lp_locked_pct    ?? null,
        rug_risks:        rug?.risk_names        ?? [],
        mint_authority_revoked:   scoreData.mint_authority_revoked,
        freeze_authority_revoked: scoreData.freeze_authority_revoked,
        description:    grad?.description || "",
        socials:        [...(grad?.socials || []), ...(pair._socials || [])].filter((s, i, a) => a.findIndex(x => x.url === s.url) === i),
        websites:       pair._websites || [],
        narrative:      detectNarrative(grad?.name || "", grad?.symbol || "", grad?.description || ""),
        pair_url:       pair.url || null,
        sub_scores,
        composite_score,
        detectedAt:     now,
        milestones_hit: [],
      };

      state.tokens = [token, ...(state.tokens || []).filter(t => t.mint !== mint)].slice(0, MAX_TOKENS);
      state.alerts = state.alerts || {};
      state.alerts[mint] = now;

      // Open a paper trade for this detection
      if (!state.paperTrades) state.paperTrades = defaultPaperState();
      const newTrade = openTrade(state.paperTrades, token);
      if (newTrade) {
        newTrade._liquidity = token.liquidity_usd || 0;
        summary.newTrades.push(newTrade);
      }

      // Only alert if a trade was opened (has price) — avoids "alert with no trade" confusion
      if (!newTrade && !token.detected_price) continue;

      try {
        await sendAlert(webhook, token);
        summary.alerted++;
      } catch (e) {
        summary.errors.push(e.message);
      }
    }
  }

  state.lastScan = now;

  const cutoff = now - 24 * 60 * 60 * 1000;
  for (const [mint, ts] of Object.entries(state.alerts || {})) {
    if (ts < cutoff) delete state.alerts[mint];
  }

  return summary;
}

// ── Milestone tracker ─────────────────────────────────────

const MILESTONES = [2, 3, 4, 5, 10];

async function sendMilestoneAlert(webhook, token, multiple, currentPrice, currentMC) {
  if (!webhook) return;
  const sym   = token.symbol || token.name || token.mint.slice(0, 8);
  const emoji = multiple >= 10 ? "🚀🚀🚀" : multiple >= 5 ? "🚀🚀" : multiple >= 3 ? "🔥" : "✅";
  const mc    = currentMC        ? `$${Number(currentMC).toLocaleString()}`               : "—";
  const mc0   = token.detected_mc ? `$${Number(token.detected_mc).toLocaleString()}`      : "—";
  const cp    = currentPrice      ? `$${parseFloat(currentPrice).toExponential(3)}`        : "—";
  const cp0   = token.detected_price ? `$${parseFloat(token.detected_price).toExponential(3)}` : "—";

  await fetch(webhook, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      embeds: [{
        title: `${emoji} ${sym} hit ${multiple}x — MemeScreener Milestone`,
        url: token.pair_url || undefined,
        color: multiple >= 5 ? 0xa78bfa : multiple >= 3 ? 0xf59e0b : 0x22c55e,
        fields: [
          { name: "Mint CA",         value: `\`${token.mint}\``, inline: false },
          { name: "Milestone",       value: `${multiple}x from detection`, inline: true },
          { name: "Current Price",   value: cp,  inline: true },
          { name: "Current MC",      value: mc,  inline: true },
          { name: "Detected Price",  value: cp0, inline: true },
          { name: "MC at Detection", value: mc0, inline: true },
          { name: "Detected",        value: `<t:${Math.floor(token.detectedAt / 1000)}:R>`, inline: true },
        ],
        footer: { text: "Soloris · MemeScreener Milestones" },
        timestamp: new Date().toISOString(),
      }],
    }),
  });
}

// Returns { checked, pending } where pending is a list of alerts to fire AFTER state is saved.
// Caller must: (1) save state, then (2) call fireMilestonePending(pending).
// This guarantees milestones_hit is persisted before Discord fires, so a webhook
// failure or function timeout can never cause the same milestone to re-send.
async function checkMemeMilestones(state, { webhook } = {}) {
  const tokens = (state.tokens || []).filter(t => t.detected_price && t.detected_price > 0);
  if (!tokens.length) return { checked: 0, pending: [] };

  const mints = tokens.map(t => t.mint);
  let pairMap = {};
  try { pairMap = await fetchDexPairs(mints); } catch { return { checked: 0, pending: [] }; }

  const pending = [];

  for (const token of state.tokens) {
    if (!token.detected_price || token.detected_price <= 0) continue;
    const pair = pairMap[token.mint];
    if (!pair?.priceUsd) continue;

    const currentPrice = parseFloat(pair.priceUsd);
    const currentMC    = pair.fdv ? parseFloat(pair.fdv) : null;
    const multiple     = currentPrice / token.detected_price;

    for (const m of MILESTONES) {
      if (multiple >= m && !(token.milestones_hit || []).includes(`${m}x`)) {
        // Mark as hit in state NOW — persisted by caller before alert fires
        token.milestones_hit = [...(token.milestones_hit || []), `${m}x`];
        pending.push({ webhook, token: { ...token }, multiple: m, currentPrice, currentMC });
      }
    }

    token.current_price    = currentPrice;
    token.current_mc       = currentMC;
    token.current_multiple = Math.round(multiple * 10) / 10;
  }

  return { checked: tokens.length, pending };
}

async function fireMilestonePending(pending) {
  let count = 0;
  for (const { webhook, token, multiple, currentPrice, currentMC } of (pending || [])) {
    try {
      await sendMilestoneAlert(webhook, token, multiple, currentPrice, currentMC);
      count++;
    } catch { /* non-fatal */ }
  }
  return count;
}

module.exports = { runMemeAutoScan, checkMemeMilestones, fireMilestonePending, defaultState };
