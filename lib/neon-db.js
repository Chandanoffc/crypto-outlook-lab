const crypto = require("crypto");

// pg works everywhere — Supabase pooler supports standard PostgreSQL protocol.
// @neondatabase/serverless only works with Neon's proprietary WebSocket protocol.
const { Pool } = require("pg");

let pool = null;
let schemaReady = null;

function hasDatabase() {
  return Boolean(String(process.env.DATABASE_URL || "").trim());
}

function getPool() {
  if (!hasDatabase()) return null;
  if (!pool) {
    const isServerless = !!(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      family: 4,
      ssl: { rejectUnauthorized: false },
      // Serverless: new connection per invocation, no idle keepalive
      max:                       isServerless ? 1 : 10,
      idleTimeoutMillis:         isServerless ? 0 : 10000,
      allowExitOnIdle:           isServerless,
      connectionTimeoutMillis:   8000,  // throw rather than hang if DB is unreachable
    });
  }
  return pool;
}

function buildSkipped(reason) {
  return {
    ok: true,
    skipped: true,
    reason,
  };
}

function asDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function asNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function asInteger(value) {
  const number = Number(value);
  return Number.isInteger(number) ? number : null;
}

function asText(value, maxLength = 255) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (!text) return null;
  return text.slice(0, maxLength);
}

function asJson(value) {
  return JSON.stringify(value ?? {});
}

async function ensureSchema() {
  if (!hasDatabase()) return buildSkipped("DATABASE_URL not configured.");
  if (!schemaReady) {
    schemaReady = (async () => {
      const client = await getPool().connect();
      try {
        await client.query(`
          CREATE TABLE IF NOT EXISTS signal_events (
            id BIGSERIAL PRIMARY KEY,
            event_id TEXT NOT NULL UNIQUE,
            source TEXT NOT NULL,
            strategy TEXT NOT NULL,
            strategy_version INTEGER,
            signal_type TEXT,
            symbol TEXT NOT NULL,
            token TEXT,
            side TEXT,
            interval TEXT,
            touch TEXT,
            strength TEXT,
            quality_score DOUBLE PRECISION,
            bias_score DOUBLE PRECISION,
            detected_at TIMESTAMPTZ,
            alerted_at TIMESTAMPTZ,
            opened_at TIMESTAMPTZ,
            event_time TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            entry_low DOUBLE PRECISION,
            entry_high DOUBLE PRECISION,
            entry_price DOUBLE PRECISION,
            tp1 DOUBLE PRECISION,
            tp2 DOUBLE PRECISION,
            stop_loss DOUBLE PRECISION,
            leverage INTEGER,
            price_precision INTEGER,
            metadata JSONB NOT NULL DEFAULT '{}'::JSONB
          )
        `);
        await client.query(`
          CREATE TABLE IF NOT EXISTS trade_events (
            id BIGSERIAL PRIMARY KEY,
            event_id TEXT NOT NULL UNIQUE,
            trade_id TEXT NOT NULL,
            source TEXT NOT NULL,
            strategy TEXT NOT NULL,
            strategy_version INTEGER,
            event_type TEXT NOT NULL,
            symbol TEXT NOT NULL,
            side TEXT,
            event_time TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            detected_at TIMESTAMPTZ,
            opened_at TIMESTAMPTZ,
            closed_at TIMESTAMPTZ,
            entry_price DOUBLE PRECISION,
            exit_price DOUBLE PRECISION,
            tp1 DOUBLE PRECISION,
            tp2 DOUBLE PRECISION,
            stop_loss DOUBLE PRECISION,
            leverage INTEGER,
            quantity DOUBLE PRECISION,
            margin_used DOUBLE PRECISION,
            quality_score DOUBLE PRECISION,
            return_pct DOUBLE PRECISION,
            pnl_usd DOUBLE PRECISION,
            balance_after DOUBLE PRECISION,
            metadata JSONB NOT NULL DEFAULT '{}'::JSONB
          )
        `);
        await client.query(`
          CREATE TABLE IF NOT EXISTS alert_deliveries (
            id BIGSERIAL PRIMARY KEY,
            delivery_id TEXT NOT NULL UNIQUE,
            source TEXT NOT NULL,
            strategy TEXT,
            event_type TEXT,
            symbol TEXT,
            title TEXT,
            destination TEXT NOT NULL,
            status TEXT NOT NULL,
            error TEXT,
            sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            payload JSONB NOT NULL DEFAULT '{}'::JSONB
          )
        `);
        await client.query(`
          CREATE TABLE IF NOT EXISTS runtime_states (
            engine TEXT PRIMARY KEY,
            state JSONB NOT NULL DEFAULT '{}'::JSONB,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          )
        `);
      } finally {
        client.release();
      }
      return {
        ok: true,
      };
    })().catch((error) => {
      schemaReady = null;
      throw error;
    });
  }
  return schemaReady;
}

async function insertSignalEvent(event = {}) {
  if (!hasDatabase()) return buildSkipped("DATABASE_URL not configured.");
  await ensureSchema();
  const client = await getPool().connect();
  try {
    const eventId = asText(event.eventId, 120) || crypto.randomUUID();
    await client.query(
      `
        INSERT INTO signal_events (
          event_id, source, strategy, strategy_version, signal_type, symbol, token, side, interval, touch,
          strength, quality_score, bias_score, detected_at, alerted_at, opened_at, event_time, entry_low,
          entry_high, entry_price, tp1, tp2, stop_loss, leverage, price_precision, metadata
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
          $11, $12, $13, $14, $15, $16, $17, $18,
          $19, $20, $21, $22, $23, $24, $25, $26::jsonb
        )
        ON CONFLICT (event_id) DO NOTHING
      `,
      [
        eventId,
        asText(event.source, 80) || "client",
        asText(event.strategy, 80) || "unknown",
        asInteger(event.strategyVersion),
        asText(event.signalType, 80),
        asText(event.symbol, 40) || "UNKNOWN",
        asText(event.token, 40),
        asText(event.side, 20),
        asText(event.interval, 20),
        asText(event.touch, 80),
        asText(event.strength, 80),
        asNumber(event.qualityScore),
        asNumber(event.biasScore),
        asDate(event.detectedAt),
        asDate(event.alertedAt),
        asDate(event.openedAt),
        asDate(event.eventTime) || new Date(),
        asNumber(event.entryLow),
        asNumber(event.entryHigh),
        asNumber(event.entryPrice),
        asNumber(event.tp1),
        asNumber(event.tp2),
        asNumber(event.stopLoss),
        asInteger(event.leverage),
        asInteger(event.pricePrecision),
        asJson(event.metadata),
      ]
    );
    return {
      ok: true,
      eventId,
    };
  } finally {
    client.release();
  }
}

async function insertTradeEvent(event = {}) {
  if (!hasDatabase()) return buildSkipped("DATABASE_URL not configured.");
  await ensureSchema();
  const client = await getPool().connect();
  try {
    const eventId = asText(event.eventId, 120) || crypto.randomUUID();
    await client.query(
      `
        INSERT INTO trade_events (
          event_id, trade_id, source, strategy, strategy_version, event_type, symbol, side, event_time,
          detected_at, opened_at, closed_at, entry_price, exit_price, tp1, tp2, stop_loss, leverage,
          quantity, margin_used, quality_score, return_pct, pnl_usd, balance_after, metadata
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9,
          $10, $11, $12, $13, $14, $15, $16, $17, $18,
          $19, $20, $21, $22, $23, $24, $25::jsonb
        )
        ON CONFLICT (event_id) DO NOTHING
      `,
      [
        eventId,
        asText(event.tradeId, 120) || "unknown",
        asText(event.source, 80) || "client",
        asText(event.strategy, 80) || "unknown",
        asInteger(event.strategyVersion),
        asText(event.eventType, 80) || "unknown",
        asText(event.symbol, 40) || "UNKNOWN",
        asText(event.side, 20),
        asDate(event.eventTime) || new Date(),
        asDate(event.detectedAt),
        asDate(event.openedAt),
        asDate(event.closedAt),
        asNumber(event.entryPrice),
        asNumber(event.exitPrice),
        asNumber(event.tp1),
        asNumber(event.tp2),
        asNumber(event.stopLoss),
        asInteger(event.leverage),
        asNumber(event.quantity),
        asNumber(event.marginUsed),
        asNumber(event.qualityScore),
        asNumber(event.returnPct),
        asNumber(event.pnlUsd),
        asNumber(event.balanceAfter),
        asJson(event.metadata),
      ]
    );
    return {
      ok: true,
      eventId,
    };
  } finally {
    client.release();
  }
}

async function insertAlertDelivery(event = {}) {
  if (!hasDatabase()) return buildSkipped("DATABASE_URL not configured.");
  await ensureSchema();
  const client = await getPool().connect();
  try {
    const deliveryId = asText(event.deliveryId, 120) || crypto.randomUUID();
    await client.query(
      `
        INSERT INTO alert_deliveries (
          delivery_id, source, strategy, event_type, symbol, title, destination, status, error, sent_at, payload
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb
        )
        ON CONFLICT (delivery_id) DO NOTHING
      `,
      [
        deliveryId,
        asText(event.source, 80) || "server",
        asText(event.strategy, 80),
        asText(event.eventType, 80),
        asText(event.symbol, 40),
        asText(event.title, 255),
        asText(event.destination, 80) || "unknown",
        asText(event.status, 80) || "unknown",
        asText(event.error, 2000),
        asDate(event.sentAt) || new Date(),
        asJson(event.payload),
      ]
    );
    return {
      ok: true,
      deliveryId,
    };
  } finally {
    client.release();
  }
}

async function getRuntimeState(engine) {
  if (!hasDatabase()) return buildSkipped("DATABASE_URL not configured.");
  await ensureSchema();
  const client = await getPool().connect();
  try {
    const result = await client.query(
      `
        SELECT engine, state, updated_at
        FROM runtime_states
        WHERE engine = $1
        LIMIT 1
      `,
      [asText(engine, 80) || "default"]
    );
    const row = result.rows[0];
    return {
      ok: true,
      found: Boolean(row),
      engine: row?.engine || asText(engine, 80) || "default",
      state: row?.state || null,
      updatedAt: row?.updated_at || null,
    };
  } finally {
    client.release();
  }
}

/**
 * Atomically claim the scan lock for an engine.
 * Stamps lastScanAt only when the stored value is older than (now - cooldownMs).
 * Returns true if this caller owns the lock, false if another scan already ran.
 */
async function tryClaimScanLock(engine, now, cooldownMs = 60_000) {
  if (!hasDatabase()) return true;
  await ensureSchema();
  const client = await getPool().connect();
  try {
    const cutoff = now - cooldownMs;
    const result = await client.query(
      `
        INSERT INTO runtime_states (engine, state, updated_at)
        VALUES ($2, jsonb_build_object('lastScanAt', $1::bigint), NOW())
        ON CONFLICT (engine) DO UPDATE
          SET state      = jsonb_set(runtime_states.state, '{lastScanAt}', to_jsonb($1::bigint), true),
              updated_at = NOW()
          WHERE COALESCE((runtime_states.state ->> 'lastScanAt')::bigint, 0) < $3
      `,
      [now, asText(engine, 80) || "default", cutoff]
    );
    return result.rowCount > 0;
  } finally {
    client.release();
  }
}

/**
 * Atomically claim the mark lock for an engine.
 * Does a conditional UPDATE that only succeeds when the stored lastMarkAt
 * is older than (now - cooldownMs). Returns true if this caller owns the
 * lock (proceed with marking), false if another concurrent request beat us.
 * Using a single SQL statement makes it race-free — Postgres serialises it.
 */
async function tryClaimMarkLock(engine, now, cooldownMs = 30_000) {
  if (!hasDatabase()) return true; // dev/no-DB: always proceed
  await ensureSchema();
  const client = await getPool().connect();
  try {
    const cutoff = now - cooldownMs;
    // INSERT creates the row on first ever call; ON CONFLICT updates only when
    // cooldown has elapsed. Uses same pattern as tryClaimScanLock so the row
    // is guaranteed to exist even if meme-papertrades was never bootstrapped.
    const result = await client.query(
      `
        INSERT INTO runtime_states (engine, state, updated_at)
        VALUES ($2, jsonb_build_object('paper', jsonb_build_object('lastMarkAt', $1::bigint)), NOW())
        ON CONFLICT (engine) DO UPDATE
          SET state      = jsonb_set(runtime_states.state, '{paper,lastMarkAt}', to_jsonb($1::bigint), true),
              updated_at = NOW()
          WHERE COALESCE((runtime_states.state -> 'paper' ->> 'lastMarkAt')::bigint, 0) < $3
      `,
      [now, asText(engine, 80) || "default", cutoff]
    );
    return result.rowCount > 0;
  } finally {
    client.release();
  }
}

async function upsertRuntimeState(engine, state) {
  if (!hasDatabase()) return buildSkipped("DATABASE_URL not configured.");
  await ensureSchema();
  const client = await getPool().connect();
  try {
    const runtimeEngine = asText(engine, 80) || "default";
    const result = await client.query(
      `
        INSERT INTO runtime_states (engine, state, updated_at)
        VALUES ($1, $2::jsonb, NOW())
        ON CONFLICT (engine)
        DO UPDATE SET state = EXCLUDED.state, updated_at = NOW()
        RETURNING engine, state, updated_at
      `,
      [runtimeEngine, asJson(state)]
    );
    return {
      ok: true,
      engine: result.rows[0]?.engine || runtimeEngine,
      state: result.rows[0]?.state || state || {},
      updatedAt: result.rows[0]?.updated_at || new Date(),
    };
  } finally {
    client.release();
  }
}

async function listTradeEventsByStrategy(strategy, limit = 500) {
  if (!hasDatabase()) return buildSkipped("DATABASE_URL not configured.");
  await ensureSchema();
  const client = await getPool().connect();
  try {
    const safeLimit = Math.max(1, Math.min(2000, Number(limit) || 500));
    const result = await client.query(
      `
        SELECT
          event_id,
          trade_id,
          source,
          strategy,
          strategy_version,
          event_type,
          symbol,
          side,
          event_time,
          detected_at,
          opened_at,
          closed_at,
          entry_price,
          exit_price,
          tp1,
          tp2,
          stop_loss,
          leverage,
          quantity,
          margin_used,
          quality_score,
          return_pct,
          pnl_usd,
          balance_after,
          metadata
        FROM trade_events
        WHERE strategy = $1
        ORDER BY event_time ASC, id ASC
        LIMIT $2
      `,
      [asText(strategy, 80) || "unknown", safeLimit]
    );
    return {
      ok: true,
      rows: result.rows || [],
    };
  } finally {
    client.release();
  }
}

async function queryCompetitionStats(lookbackHours = 720) {
  if (!hasDatabase()) return buildSkipped("DATABASE_URL not configured.");
  await ensureSchema();
  const client = await getPool().connect();
  try {
    const safeLookback = Math.max(1, Math.round(Number(lookbackHours) || 720));
    const result = await client.query(
      `
        SELECT
          strategy,
          event_type,
          COUNT(*) AS count,
          COALESCE(AVG(CASE WHEN return_pct IS NOT NULL AND return_pct <> 0 THEN return_pct END), 0) AS avg_return_pct,
          COALESCE(SUM(COALESCE(pnl_usd, 0)), 0) AS total_pnl_usd,
          COALESCE(AVG(quality_score), 0) AS avg_quality
        FROM trade_events
        WHERE strategy IN ('house_trend', 'ema_book')
          AND event_type IN ('tp_hit', 'sl_hit', 'break_even_exit')
          AND event_time >= NOW() - ($1 * INTERVAL '1 hour')
        GROUP BY strategy, event_type
        ORDER BY strategy, event_type
      `,
      [safeLookback]
    );
    return { ok: true, rows: result.rows || [], lookbackHours: safeLookback };
  } finally {
    client.release();
  }
}

module.exports = {
  hasDatabase,
  ensureSchema,
  insertSignalEvent,
  insertTradeEvent,
  insertAlertDelivery,
  getRuntimeState,
  upsertRuntimeState,
  tryClaimScanLock,
  tryClaimMarkLock,
  listTradeEventsByStrategy,
  queryCompetitionStats,
};
