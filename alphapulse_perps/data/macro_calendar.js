"use strict";

// ─── Macro Calendar Blocker ───────────────────────────────────────────────────
// Hardcoded FOMC / CPI / NFP schedule through mid-2027.
// Blocks signals 2h before high-impact events and until 1h after.
// No external API — zero deps, zero failure modes.
//
// All times in UTC. Source: Fed calendar + BLS release schedule.

const EVENTS = [
  // ── 2026 ──
  // CPI (BLS releases at 12:30 UTC / 08:30 ET)
  { type: "CPI",  date: "2026-01-14T12:30:00Z" },
  { type: "CPI",  date: "2026-02-11T13:30:00Z" },
  { type: "CPI",  date: "2026-03-11T12:30:00Z" },
  { type: "CPI",  date: "2026-04-10T12:30:00Z" },
  { type: "CPI",  date: "2026-05-13T12:30:00Z" },
  { type: "CPI",  date: "2026-06-10T12:30:00Z" },
  { type: "CPI",  date: "2026-07-14T12:30:00Z" },
  { type: "CPI",  date: "2026-08-12T12:30:00Z" },
  { type: "CPI",  date: "2026-09-10T12:30:00Z" },
  { type: "CPI",  date: "2026-10-14T12:30:00Z" },
  { type: "CPI",  date: "2026-11-12T13:30:00Z" },
  { type: "CPI",  date: "2026-12-10T13:30:00Z" },
  // FOMC (rate decisions at 18:00 UTC / 14:00 ET)
  { type: "FOMC", date: "2026-01-28T19:00:00Z" },
  { type: "FOMC", date: "2026-03-18T18:00:00Z" },
  { type: "FOMC", date: "2026-05-06T18:00:00Z" },
  { type: "FOMC", date: "2026-06-17T18:00:00Z" },
  { type: "FOMC", date: "2026-07-29T18:00:00Z" },
  { type: "FOMC", date: "2026-09-16T18:00:00Z" },
  { type: "FOMC", date: "2026-11-04T19:00:00Z" },
  { type: "FOMC", date: "2026-12-16T19:00:00Z" },
  // NFP (BLS releases at 12:30 UTC first Friday of month)
  { type: "NFP",  date: "2026-01-09T13:30:00Z" },
  { type: "NFP",  date: "2026-02-06T13:30:00Z" },
  { type: "NFP",  date: "2026-03-06T13:30:00Z" },
  { type: "NFP",  date: "2026-04-03T12:30:00Z" },
  { type: "NFP",  date: "2026-05-01T12:30:00Z" },
  { type: "NFP",  date: "2026-06-05T12:30:00Z" },
  { type: "NFP",  date: "2026-07-10T12:30:00Z" },
  { type: "NFP",  date: "2026-08-07T12:30:00Z" },
  { type: "NFP",  date: "2026-09-04T12:30:00Z" },
  { type: "NFP",  date: "2026-10-02T12:30:00Z" },
  { type: "NFP",  date: "2026-11-06T13:30:00Z" },
  { type: "NFP",  date: "2026-12-04T13:30:00Z" },
  // ── 2027 ──
  { type: "CPI",  date: "2027-01-13T13:30:00Z" },
  { type: "CPI",  date: "2027-02-10T13:30:00Z" },
  { type: "CPI",  date: "2027-03-10T12:30:00Z" },
  { type: "CPI",  date: "2027-04-13T12:30:00Z" },
  { type: "CPI",  date: "2027-05-12T12:30:00Z" },
  { type: "CPI",  date: "2027-06-10T12:30:00Z" },
  { type: "FOMC", date: "2027-01-27T19:00:00Z" },
  { type: "FOMC", date: "2027-03-17T18:00:00Z" },
  { type: "FOMC", date: "2027-05-05T18:00:00Z" },
  { type: "FOMC", date: "2027-06-16T18:00:00Z" },
  { type: "NFP",  date: "2027-01-08T13:30:00Z" },
  { type: "NFP",  date: "2027-02-05T13:30:00Z" },
  { type: "NFP",  date: "2027-03-05T13:30:00Z" },
  { type: "NFP",  date: "2027-04-02T12:30:00Z" },
  { type: "NFP",  date: "2027-05-07T12:30:00Z" },
  { type: "NFP",  date: "2027-06-04T12:30:00Z" },
];

// Block 2h before the event and 1h after (3h window total)
const BLOCK_BEFORE_MS = 2 * 60 * 60 * 1000;
const BLOCK_AFTER_MS  = 1 * 60 * 60 * 1000;

/**
 * Returns { blocked: bool, reason: string|null, status: string, nextEvent: obj|null }
 */
function checkMacroBlock(now = new Date()) {
  const ts = now.getTime();

  for (const ev of EVENTS) {
    const evTs = new Date(ev.date).getTime();
    const windowStart = evTs - BLOCK_BEFORE_MS;
    const windowEnd   = evTs + BLOCK_AFTER_MS;

    if (ts >= windowStart && ts <= windowEnd) {
      const minToEvent = Math.round((evTs - ts) / 60000);
      const label = minToEvent > 0
        ? `${ev.type} in ${minToEvent}m`
        : `${ev.type} ${Math.abs(minToEvent)}m ago`;
      return {
        blocked: true,
        reason: label,
        status: `Blocked — ${label}`,
        nextEvent: ev,
      };
    }
  }

  // Find the next upcoming event
  const upcoming = EVENTS
    .map((e) => ({ ...e, ts: new Date(e.date).getTime() }))
    .filter((e) => e.ts > ts)
    .sort((a, b) => a.ts - b.ts)[0] ?? null;

  if (upcoming) {
    const hoursAway = ((upcoming.ts - ts) / 3600000).toFixed(1);
    return {
      blocked: false,
      reason: null,
      status: `Next: ${upcoming.type} in ${hoursAway}h`,
      nextEvent: upcoming,
    };
  }

  return { blocked: false, reason: null, status: "No events scheduled", nextEvent: null };
}

module.exports = { checkMacroBlock };
