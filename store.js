'use strict';

/**
 * Storage layer for SENTINEL-3.
 *
 * Two implementations share one interface:
 *   - postgresStore: production. Data survives restarts and redeploys.
 *   - memoryStore:   development only. All data is lost when the process exits.
 *
 * Message status flow (direction OUT, dashboard -> node):
 *   QUEUED -> SENT -> DELIVERED
 *   QUEUED/SENT -> FAILED (transmit failure, no acknowledgement, or expired)
 *   FAILED -> DELIVERED is allowed: a late acknowledgement is still proof of delivery.
 * Replies from a node (direction IN) are stored with status REPLY.
 */

const OUT = 'OUT';
const IN = 'IN';

// Which source statuses may move to each target status.
const ALLOWED_FROM = {
  SENT: ['QUEUED'],
  DELIVERED: ['QUEUED', 'SENT', 'FAILED'],
  FAILED: ['QUEUED', 'SENT'],
};

const iso = (v) => (v == null ? null : new Date(v).toISOString());

/* ------------------------------------------------------------------ */
/* In-memory store (development only)                                  */
/* ------------------------------------------------------------------ */

function memoryStore() {
  const nodes = new Map();
  const messages = [];
  let nextId = 1;
  let stationSeen = null;

  const copy = (o) => (o ? { ...o } : null);

  return {
    kind: 'memory',

    async init() {},
    async ping() {},
    async close() {},

    async touchStation() {
      stationSeen = new Date().toISOString();
    },
    async getStationSeen() {
      return stationSeen;
    },

    async upsertTelemetry(t) {
      const now = new Date().toISOString();
      const prev = nodes.get(t.nodeId) || {
        nodeId: t.nodeId,
        lat: null,
        lon: null,
        altitude: null,
        speed: null,
        satellites: null,
        battery: null,
        deviceTime: null,
        lastFixAt: null,
      };
      const row = { ...prev, lastSeen: now };
      if (t.lat != null) {
        row.lat = t.lat;
        row.lon = t.lon;
        row.altitude = t.altitude;
        row.speed = t.speed;
        row.lastFixAt = now;
      }
      if (t.satellites != null) row.satellites = t.satellites;
      if (t.battery != null) row.battery = t.battery;
      if (t.deviceTime != null) row.deviceTime = t.deviceTime;
      nodes.set(t.nodeId, row);
      return copy(row);
    },

    async getNodes() {
      return [...nodes.values()].map(copy);
    },

    async createMessage({ nodeId, text }) {
      const now = new Date().toISOString();
      const m = {
        id: nextId++,
        nodeId,
        direction: OUT,
        text,
        status: 'QUEUED',
        replyTo: null,
        error: null,
        createdAt: now,
        sentAt: null,
        deliveredAt: null,
        updatedAt: now,
      };
      messages.push(m);
      return copy(m);
    },

    async createReply({ nodeId, text, replyTo }) {
      const now = new Date().toISOString();
      const m = {
        id: nextId++,
        nodeId,
        direction: IN,
        text,
        status: 'REPLY',
        replyTo: replyTo ?? null,
        error: null,
        createdAt: now,
        sentAt: null,
        deliveredAt: null,
        updatedAt: now,
      };
      messages.push(m);
      return copy(m);
    },

    async getMessage(id) {
      return copy(messages.find((m) => m.id === id));
    },

    async listMessages({ limit, nodeId }) {
      let list = messages;
      if (nodeId) list = list.filter((m) => m.nodeId === nodeId);
      return list.slice(-limit).reverse().map(copy);
    },

    async pendingForNode(nodeId, limit = 10) {
      return messages
        .filter((m) => m.nodeId === nodeId && m.direction === OUT && m.status === 'QUEUED')
        .slice(0, limit)
        .map(copy);
    },

    /** Move an outgoing message to a new status. Returns { message, changed } or null if unknown. */
    async transition(id, to, error = null) {
      const m = messages.find((x) => x.id === id && x.direction === OUT);
      if (!m) return null;
      if (!ALLOWED_FROM[to].includes(m.status)) return { message: copy(m), changed: false };
      const now = new Date().toISOString();
      m.status = to;
      m.updatedAt = now;
      m.error = to === 'FAILED' ? error : null;
      if (to === 'SENT') m.sentAt = now;
      if (to === 'DELIVERED') m.deliveredAt = now;
      return { message: copy(m), changed: true };
    },

    async expireMessages({ ackTimeoutSec, queueTtlSec }) {
      const now = Date.now();
      let n = 0;
      for (const m of messages) {
        if (m.direction !== OUT) continue;
        if (m.status === 'SENT' && ackTimeoutSec > 0 && now - Date.parse(m.sentAt) > ackTimeoutSec * 1000) {
          m.status = 'FAILED';
          m.error = 'No acknowledgement from the node';
          m.updatedAt = new Date().toISOString();
          n++;
        } else if (m.status === 'QUEUED' && queueTtlSec > 0 && now - Date.parse(m.createdAt) > queueTtlSec * 1000) {
          m.status = 'FAILED';
          m.error = 'Expired before the main station collected it';
          m.updatedAt = new Date().toISOString();
          n++;
        }
      }
      return n;
    },
  };
}

/* ------------------------------------------------------------------ */
/* PostgreSQL store (production)                                       */
/* ------------------------------------------------------------------ */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS nodes (
  node_id      TEXT PRIMARY KEY,
  lat          DOUBLE PRECISION,
  lon          DOUBLE PRECISION,
  altitude     DOUBLE PRECISION,
  speed        DOUBLE PRECISION,
  satellites   INTEGER,
  battery      INTEGER,
  device_time  TIMESTAMPTZ,
  last_seen    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_fix_at  TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS messages (
  id            BIGSERIAL PRIMARY KEY,
  node_id       TEXT NOT NULL,
  direction     TEXT NOT NULL CHECK (direction IN ('OUT','IN')),
  text          TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('QUEUED','SENT','DELIVERED','FAILED','REPLY')),
  reply_to      BIGINT,
  error         TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at       TIMESTAMPTZ,
  delivered_at  TIMESTAMPTZ,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS messages_pending_idx ON messages (node_id, status, direction);

CREATE TABLE IF NOT EXISTS meta (
  key    TEXT PRIMARY KEY,
  value  TIMESTAMPTZ NOT NULL
);
`;

const mapNode = (r) => ({
  nodeId: r.node_id,
  lat: r.lat,
  lon: r.lon,
  altitude: r.altitude,
  speed: r.speed,
  satellites: r.satellites,
  battery: r.battery,
  deviceTime: iso(r.device_time),
  lastSeen: iso(r.last_seen),
  lastFixAt: iso(r.last_fix_at),
});

const mapMessage = (r) => ({
  id: Number(r.id),
  nodeId: r.node_id,
  direction: r.direction,
  text: r.text,
  status: r.status,
  replyTo: r.reply_to == null ? null : Number(r.reply_to),
  error: r.error,
  createdAt: iso(r.created_at),
  sentAt: iso(r.sent_at),
  deliveredAt: iso(r.delivered_at),
  updatedAt: iso(r.updated_at),
});

function postgresStore({ databaseUrl, ssl }) {
  const { Pool } = require('pg');
  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: ssl ? { rejectUnauthorized: false } : undefined,
    max: 8,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
  });
  pool.on('error', (err) => console.error('[db] idle client error:', err.message));

  const q = (text, params) => pool.query(text, params);

  return {
    kind: 'postgres',

    async init() {
      await q(SCHEMA);
    },
    async ping() {
      await q('SELECT 1');
    },
    async close() {
      await pool.end();
    },

    async touchStation() {
      await q(
        `INSERT INTO meta (key, value) VALUES ('station_seen', now())
         ON CONFLICT (key) DO UPDATE SET value = now()`
      );
    },
    async getStationSeen() {
      const { rows } = await q(`SELECT value FROM meta WHERE key = 'station_seen'`);
      return rows[0] ? iso(rows[0].value) : null;
    },

    async upsertTelemetry(t) {
      const fixAt = t.lat != null ? new Date() : null;
      const { rows } = await q(
        `INSERT INTO nodes (node_id, lat, lon, altitude, speed, satellites, battery, device_time, last_seen, last_fix_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now(), $9)
         ON CONFLICT (node_id) DO UPDATE SET
           lat         = CASE WHEN EXCLUDED.lat IS NULL THEN nodes.lat ELSE EXCLUDED.lat END,
           lon         = CASE WHEN EXCLUDED.lat IS NULL THEN nodes.lon ELSE EXCLUDED.lon END,
           altitude    = CASE WHEN EXCLUDED.lat IS NULL THEN nodes.altitude ELSE EXCLUDED.altitude END,
           speed       = CASE WHEN EXCLUDED.lat IS NULL THEN nodes.speed ELSE EXCLUDED.speed END,
           satellites  = COALESCE(EXCLUDED.satellites, nodes.satellites),
           battery     = COALESCE(EXCLUDED.battery, nodes.battery),
           device_time = COALESCE(EXCLUDED.device_time, nodes.device_time),
           last_seen   = now(),
           last_fix_at = COALESCE(EXCLUDED.last_fix_at, nodes.last_fix_at)
         RETURNING *`,
        [t.nodeId, t.lat, t.lon, t.altitude, t.speed, t.satellites, t.battery, t.deviceTime, fixAt]
      );
      return mapNode(rows[0]);
    },

    async getNodes() {
      const { rows } = await q('SELECT * FROM nodes');
      return rows.map(mapNode);
    },

    async createMessage({ nodeId, text }) {
      const { rows } = await q(
        `INSERT INTO messages (node_id, direction, text, status) VALUES ($1, 'OUT', $2, 'QUEUED') RETURNING *`,
        [nodeId, text]
      );
      return mapMessage(rows[0]);
    },

    async createReply({ nodeId, text, replyTo }) {
      const { rows } = await q(
        `INSERT INTO messages (node_id, direction, text, status, reply_to) VALUES ($1, 'IN', $2, 'REPLY', $3) RETURNING *`,
        [nodeId, text, replyTo ?? null]
      );
      return mapMessage(rows[0]);
    },

    async getMessage(id) {
      const { rows } = await q('SELECT * FROM messages WHERE id = $1', [id]);
      return rows[0] ? mapMessage(rows[0]) : null;
    },

    async listMessages({ limit, nodeId }) {
      const { rows } = nodeId
        ? await q('SELECT * FROM messages WHERE node_id = $1 ORDER BY id DESC LIMIT $2', [nodeId, limit])
        : await q('SELECT * FROM messages ORDER BY id DESC LIMIT $1', [limit]);
      return rows.map(mapMessage);
    },

    async pendingForNode(nodeId, limit = 10) {
      const { rows } = await q(
        `SELECT * FROM messages
         WHERE node_id = $1 AND direction = 'OUT' AND status = 'QUEUED'
         ORDER BY id LIMIT $2`,
        [nodeId, limit]
      );
      return rows.map(mapMessage);
    },

    async transition(id, to, error = null) {
      const { rows } = await q(
        `UPDATE messages SET
           status       = $2::text,
           updated_at   = now(),
           sent_at      = CASE WHEN $2::text = 'SENT' THEN now() ELSE sent_at END,
           delivered_at = CASE WHEN $2::text = 'DELIVERED' THEN now() ELSE delivered_at END,
           error        = CASE WHEN $2::text = 'FAILED' THEN $4::text ELSE NULL END
         WHERE id = $1 AND direction = 'OUT' AND status = ANY($3::text[])
         RETURNING *`,
        [id, to, ALLOWED_FROM[to], error]
      );
      if (rows[0]) return { message: mapMessage(rows[0]), changed: true };
      const existing = await this.getMessage(id);
      if (!existing || existing.direction !== OUT) return null;
      return { message: existing, changed: false };
    },

    async expireMessages({ ackTimeoutSec, queueTtlSec }) {
      let n = 0;
      if (ackTimeoutSec > 0) {
        const r = await q(
          `UPDATE messages SET status = 'FAILED', error = 'No acknowledgement from the node', updated_at = now()
           WHERE direction = 'OUT' AND status = 'SENT' AND sent_at < now() - make_interval(secs => $1::double precision)`,
          [ackTimeoutSec]
        );
        n += r.rowCount;
      }
      if (queueTtlSec > 0) {
        const r = await q(
          `UPDATE messages SET status = 'FAILED', error = 'Expired before the main station collected it', updated_at = now()
           WHERE direction = 'OUT' AND status = 'QUEUED' AND created_at < now() - make_interval(secs => $1::double precision)`,
          [queueTtlSec]
        );
        n += r.rowCount;
      }
      return n;
    },
  };
}

function createStore({ databaseUrl, ssl }) {
  return databaseUrl ? postgresStore({ databaseUrl, ssl }) : memoryStore();
}

module.exports = { createStore, memoryStore, postgresStore };
