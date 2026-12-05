'use strict';

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { createStore } = require('./store');

/* ------------------------------------------------------------------ */
/* Configuration                                                       */
/* ------------------------------------------------------------------ */

function intEnv(env, name, fallback, min, max) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return n;
}

function loadConfig(env = process.env) {
  const errors = [];
  const production = env.NODE_ENV === 'production';
  const deviceKey = env.DEVICE_API_KEY || '';
  const dashboardKey = env.DASHBOARD_API_KEY || '';

  if (deviceKey.length < 16) errors.push('DEVICE_API_KEY must be set and at least 16 characters long.');
  if (dashboardKey.length < 16) errors.push('DASHBOARD_API_KEY must be set and at least 16 characters long.');
  if (deviceKey && deviceKey === dashboardKey) errors.push('DEVICE_API_KEY and DASHBOARD_API_KEY must be different.');

  const databaseUrl = env.DATABASE_URL || '';
  if (production && !databaseUrl) {
    errors.push('DATABASE_URL is required when NODE_ENV=production (PostgreSQL). Memory mode is for local development only.');
  }

  const nodeIds = (env.NODE_IDS || '01,02')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (nodeIds.length === 0 || nodeIds.some((id) => !/^[A-Za-z0-9_-]{1,8}$/.test(id))) {
    errors.push('NODE_IDS must be a comma-separated list of 1-8 character IDs (letters, digits, - or _).');
  }

  let numbers = {};
  try {
    numbers = {
      port: intEnv(env, 'PORT', 3000, 1, 65535),
      onlineTimeoutSec: intEnv(env, 'ONLINE_TIMEOUT_SEC', 120, 10, 86400),
      stationTimeoutSec: intEnv(env, 'STATION_TIMEOUT_SEC', 90, 10, 86400),
      ackTimeoutSec: intEnv(env, 'ACK_TIMEOUT_SEC', 120, 0, 86400),
      queueTtlSec: intEnv(env, 'QUEUE_TTL_SEC', 3600, 0, 604800),
      messageMaxBytes: intEnv(env, 'MESSAGE_MAX_BYTES', 120, 1, 200),
    };
  } catch (e) {
    errors.push(e.message);
  }

  if (errors.length) {
    const err = new Error('Invalid configuration:\n - ' + errors.join('\n - '));
    err.isConfig = true;
    throw err;
  }

  return {
    production,
    deviceKey,
    dashboardKey,
    databaseUrl,
    databaseSsl: env.DATABASE_SSL === 'true',
    nodeIds,
    ...numbers,
  };
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

const sha256 = (s) => crypto.createHash('sha256').update(s).digest();
const safeEqual = (a, b) => crypto.timingSafeEqual(sha256(String(a)), sha256(String(b)));

function extractKey(req) {
  const auth = req.get('authorization');
  if (auth && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  return (req.get('x-api-key') || '').trim();
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const inRange = (v, min, max) => isNum(v) && v >= min && v <= max;

class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/* ------------------------------------------------------------------ */
/* App factory                                                         */
/* ------------------------------------------------------------------ */

function createApp({ config, store }) {
  const app = express();
  const allowedNodes = new Set(config.nodeIds);
  const SESSION_COOKIE = 's3_session';
  const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

  // Session tokens are HMAC-signed with a key derived from DASHBOARD_API_KEY.
  // Changing the dashboard key therefore signs everyone out.
  const sessionKey = crypto.createHmac('sha256', config.dashboardKey).update('sentinel3-session-v1').digest();
  const sign = (payload) => crypto.createHmac('sha256', sessionKey).update(payload).digest('base64url');

  function makeSession() {
    const exp = String(Date.now() + SESSION_TTL_MS);
    return `${exp}.${sign(exp)}`;
  }
  function validSession(token) {
    if (!token) return false;
    const [exp, sig] = token.split('.');
    if (!exp || !sig) return false;
    const expected = sign(exp);
    if (sig.length !== expected.length) return false;
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return false;
    return Number(exp) > Date.now();
  }

  /* ---- auth middleware ---- */

  const requireDevice = wrap(async (req, res, next) => {
    const key = extractKey(req);
    if (!key || !safeEqual(key, config.deviceKey)) {
      throw new HttpError(401, 'unauthorized', 'Missing or invalid device API key.');
    }
    // Any authenticated call from the main station counts as a heartbeat.
    await store.touchStation();
    next();
  });

  function requireDashboard(req, res, next) {
    const cookies = parseCookies(req.headers.cookie);
    if (validSession(cookies[SESSION_COOKIE])) return next();
    const key = extractKey(req);
    if (key && safeEqual(key, config.dashboardKey)) return next();
    return next(new HttpError(401, 'unauthorized', 'Sign in with the dashboard key.'));
  }

  /* ---- validation ---- */

  function parseNodeId(v) {
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 100) v = String(v).padStart(2, '0');
    if (typeof v !== 'string') return null;
    v = v.trim();
    if (/^\d$/.test(v)) v = '0' + v;
    return allowedNodes.has(v) ? v : null;
  }

  function validateTelemetry(b) {
    const errors = [];
    const out = {
      nodeId: null,
      lat: null,
      lon: null,
      altitude: null,
      speed: null,
      satellites: null,
      battery: null,
      deviceTime: null,
    };

    out.nodeId = parseNodeId(b.nodeId);
    if (!out.nodeId) errors.push(`nodeId must be one of: ${config.nodeIds.join(', ')}`);

    const hasLat = b.lat !== undefined && b.lat !== null;
    const hasLon = b.lon !== undefined && b.lon !== null;
    if (hasLat !== hasLon) errors.push('lat and lon must be sent together');
    if (hasLat && hasLon) {
      if (!inRange(b.lat, -90, 90)) errors.push('lat must be a number between -90 and 90');
      if (!inRange(b.lon, -180, 180)) errors.push('lon must be a number between -180 and 180');
    }
    if (b.fix !== undefined && typeof b.fix !== 'boolean') errors.push('fix must be a boolean when provided');

    if (b.altitude != null && !inRange(b.altitude, -1000, 100000)) errors.push('altitude must be a number of metres between -1000 and 100000');
    if (b.speed != null && !inRange(b.speed, 0, 2000)) errors.push('speed must be a number in km/h between 0 and 2000');
    if (b.satellites != null && !(Number.isInteger(b.satellites) && b.satellites >= 0 && b.satellites <= 99)) {
      errors.push('satellites must be an integer between 0 and 99');
    }
    if (b.battery != null && !inRange(b.battery, 0, 100)) errors.push('battery must be a number between 0 and 100');

    let deviceTime = null;
    if (b.timestamp != null) {
      if (typeof b.timestamp !== 'string' || Number.isNaN(Date.parse(b.timestamp))) {
        errors.push('timestamp must be an ISO 8601 string');
      } else {
        deviceTime = new Date(b.timestamp);
      }
    }

    if (errors.length) throw new HttpError(400, 'validation_failed', 'Invalid telemetry payload.', errors);

    // A position only counts when the node says it has a fix. (0,0) is what many GPS
    // modules report before they lock, so it is treated as "no fix".
    const positionUsable = hasLat && b.fix !== false && !(b.lat === 0 && b.lon === 0);
    if (positionUsable) {
      out.lat = b.lat;
      out.lon = b.lon;
      out.altitude = b.altitude ?? null;
      out.speed = b.speed ?? null;
    }
    out.satellites = b.satellites ?? null;
    out.battery = b.battery == null ? null : Math.round(b.battery);

    // Device clocks come from GPS; ignore obviously wrong values (no lock yet, far future).
    if (deviceTime && deviceTime.getFullYear() >= 2020 && deviceTime.getTime() < Date.now() + 86400000) {
      out.deviceTime = deviceTime;
    }
    return out;
  }

  function validateText(raw, errors) {
    if (typeof raw !== 'string') {
      errors.push('text must be a string');
      return null;
    }
    const text = raw.replace(/\s+/g, ' ').trim();
    if (!text) errors.push('text must not be empty');
    else if (/[\u0000-\u001f\u007f]/.test(text)) errors.push('text must not contain control characters');
    else if (Buffer.byteLength(text, 'utf8') > config.messageMaxBytes) {
      errors.push(`text must be at most ${config.messageMaxBytes} bytes (UTF-8)`);
    }
    return text;
  }

  function parseId(raw) {
    const id = Number(raw);
    if (!/^\d{1,15}$/.test(String(raw)) || !Number.isSafeInteger(id) || id < 1) {
      throw new HttpError(400, 'invalid_id', 'Message ID must be a positive integer.');
    }
    return id;
  }

  /* ---- global middleware ---- */

  app.disable('x-powered-by');
  app.set('trust proxy', 1); // Render terminates TLS in front of the app

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          'default-src': ["'self'"],
          'img-src': ["'self'", 'data:', 'https://tile.openstreetmap.org'],
          'script-src': ["'self'"],
          'style-src': ["'self'", "'unsafe-inline'"],
          'connect-src': ["'self'"],
          'object-src': ["'none'"],
          'frame-ancestors': ["'none'"],
          'upgrade-insecure-requests': config.production ? [] : null,
        },
      },
      // OSM tiles are fetched cross-origin; keep the default referrer so their policy is satisfied.
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    })
  );

  app.use(express.json({ limit: '8kb', strict: true }));

  // State-changing API calls must be JSON. This also blocks plain cross-site form posts.
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (['POST', 'PUT', 'PATCH'].includes(req.method) && !req.is('application/json')) {
      return next(new HttpError(415, 'unsupported_media_type', 'Send the body as JSON with Content-Type: application/json.'));
    }
    next();
  });

  const apiLimiter = rateLimit({ windowMs: 60_000, limit: 600, standardHeaders: 'draft-7', legacyHeaders: false });
  const loginLimiter = rateLimit({
    windowMs: 15 * 60_000,
    limit: 10,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'too_many_attempts', message: 'Too many sign-in attempts. Try again in a few minutes.' },
  });
  const sendLimiter = rateLimit({
    windowMs: 60_000,
    limit: 30,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'rate_limited', message: 'Sending too fast. Wait a moment and try again.' },
  });
  app.use('/api', apiLimiter);

  /* ---- public routes ---- */

  app.get(
    '/health',
    wrap(async (req, res) => {
      try {
        await store.ping();
        res.json({
          status: 'ok',
          storage: store.kind === 'postgres' ? 'postgres' : 'memory (development only, data is lost on restart)',
          time: new Date().toISOString(),
        });
      } catch (e) {
        console.error('[health] database check failed:', e.message);
        res.status(503).json({ status: 'error', storage: store.kind, time: new Date().toISOString() });
      }
    })
  );

  /* ---- dashboard session ---- */

  app.post('/api/login', loginLimiter, (req, res, next) => {
    const key = req.body && req.body.key;
    if (typeof key !== 'string' || !key || !safeEqual(key, config.dashboardKey)) {
      return next(new HttpError(401, 'invalid_key', 'That dashboard key is not correct.'));
    }
    const cookie = [
      `${SESSION_COOKIE}=${makeSession()}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Strict',
      `Max-Age=${SESSION_TTL_MS / 1000}`,
      config.production ? 'Secure' : '',
    ]
      .filter(Boolean)
      .join('; ');
    res.set('Set-Cookie', cookie).json({ ok: true });
  });

  app.post('/api/logout', (req, res) => {
    res
      .set('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${config.production ? '; Secure' : ''}`)
      .json({ ok: true });
  });

  /* ---- device routes (main ESP32-S3) ---- */

  app.post(
    '/api/telemetry',
    requireDevice,
    wrap(async (req, res) => {
      const t = validateTelemetry(req.body || {});
      const row = await store.upsertTelemetry(t);
      res.json({ ok: true, nodeId: row.nodeId, receivedAt: row.lastSeen, hasPosition: row.lat != null });
    })
  );

  app.get(
    '/api/device/messages/:nodeId',
    requireDevice,
    wrap(async (req, res) => {
      const nodeId = parseNodeId(req.params.nodeId);
      if (!nodeId) throw new HttpError(404, 'unknown_node', 'Unknown node ID.');
      const pending = await store.pendingForNode(nodeId, 10);
      res.json({
        nodeId,
        messages: pending.map((m) => ({ id: m.id, text: m.text, createdAt: m.createdAt })),
      });
    })
  );

  // Shared handler for the three device-driven status changes.
  function statusRoute(target, { alreadyOk }) {
    return wrap(async (req, res) => {
      const id = parseId(req.params.id);
      const reason = target === 'FAILED' ? String((req.body && req.body.reason) || 'Transmission failed').slice(0, 200) : null;
      const result = await store.transition(id, target, reason);
      if (!result) throw new HttpError(404, 'not_found', 'Message not found.');
      const { message, changed } = result;
      if (!changed && !alreadyOk.includes(message.status)) {
        throw new HttpError(409, 'invalid_transition', `Message is ${message.status} and cannot move to ${target}.`);
      }
      res.json({ ok: true, id: message.id, status: message.status, changed });
    });
  }

  app.post('/api/device/messages/:id/sent', requireDevice, statusRoute('SENT', { alreadyOk: ['SENT', 'DELIVERED'] }));
  app.post('/api/device/messages/:id/ack', requireDevice, statusRoute('DELIVERED', { alreadyOk: ['DELIVERED'] }));
  app.post('/api/device/messages/:id/failed', requireDevice, statusRoute('FAILED', { alreadyOk: ['FAILED', 'DELIVERED'] }));

  app.post(
    '/api/device/replies',
    requireDevice,
    wrap(async (req, res) => {
      const b = req.body || {};
      const errors = [];
      const nodeId = parseNodeId(b.nodeId);
      if (!nodeId) errors.push(`nodeId must be one of: ${config.nodeIds.join(', ')}`);
      const text = validateText(b.text, errors);
      let replyTo = null;
      if (b.inReplyTo != null) {
        if (Number.isSafeInteger(b.inReplyTo) && b.inReplyTo >= 1) replyTo = b.inReplyTo;
        else errors.push('inReplyTo must be a positive integer message ID');
      }
      if (errors.length) throw new HttpError(400, 'validation_failed', 'Invalid reply payload.', errors);
      const msg = await store.createReply({ nodeId, text, replyTo });
      res.status(201).json({ ok: true, id: msg.id, status: msg.status });
    })
  );

  /* ---- dashboard routes ---- */

  app.get(
    '/api/state',
    requireDashboard,
    wrap(async (req, res) => {
      const [rows, stationSeen] = await Promise.all([store.getNodes(), store.getStationSeen()]);
      const byId = new Map(rows.map((r) => [r.nodeId, r]));
      const now = Date.now();

      const nodes = config.nodeIds.map((id) => {
        const r = byId.get(id);
        const lastSeenMs = r ? Date.parse(r.lastSeen) : null;
        return {
          nodeId: id,
          label: `NODE ${id}`,
          online: lastSeenMs != null && now - lastSeenMs <= config.onlineTimeoutSec * 1000,
          lastSeen: r ? r.lastSeen : null,
          position:
            r && r.lat != null
              ? { lat: r.lat, lon: r.lon, altitude: r.altitude, speed: r.speed, fixAt: r.lastFixAt }
              : null,
          satellites: r ? r.satellites : null,
          battery: r ? r.battery : null,
          deviceTime: r ? r.deviceTime : null,
        };
      });

      const stationMs = stationSeen ? Date.parse(stationSeen) : null;
      res.json({
        serverTime: new Date(now).toISOString(),
        station: {
          online: stationMs != null && now - stationMs <= config.stationTimeoutSec * 1000,
          lastSeen: stationSeen,
        },
        limits: {
          messageMaxBytes: config.messageMaxBytes,
          onlineTimeoutSec: config.onlineTimeoutSec,
          queueTtlSec: config.queueTtlSec,
        },
        nodes,
      });
    })
  );

  app.post(
    '/api/messages',
    requireDashboard,
    sendLimiter,
    wrap(async (req, res) => {
      const b = req.body || {};
      const errors = [];
      const nodeId = parseNodeId(b.nodeId);
      if (!nodeId) errors.push(`nodeId must be one of: ${config.nodeIds.join(', ')}`);
      const text = validateText(b.text, errors);
      if (errors.length) throw new HttpError(400, 'validation_failed', errors.join('; '), errors);
      const msg = await store.createMessage({ nodeId, text });
      res.status(201).json({ ok: true, message: msg });
    })
  );

  app.get(
    '/api/messages',
    requireDashboard,
    wrap(async (req, res) => {
      let limit = 100;
      if (req.query.limit !== undefined) {
        limit = Number(req.query.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
          throw new HttpError(400, 'invalid_limit', 'limit must be an integer between 1 and 200.');
        }
      }
      let nodeId = null;
      if (req.query.nodeId !== undefined) {
        nodeId = parseNodeId(req.query.nodeId);
        if (!nodeId) throw new HttpError(400, 'unknown_node', 'Unknown node ID.');
      }
      res.json({ messages: await store.listMessages({ limit, nodeId }) });
    })
  );

  /* ---- static dashboard ---- */

  const leafletDist = path.join(path.dirname(require.resolve('leaflet/package.json')), 'dist');
  app.use('/vendor/leaflet', express.static(leafletDist, { maxAge: '7d' }));
  app.use(express.static(path.join(__dirname, 'public'), { maxAge: config.production ? '5m' : 0 }));

  /* ---- fallbacks ---- */

  app.use('/api', (req, res, next) => next(new HttpError(404, 'not_found', 'No such API route.')));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'payload_too_large', message: 'Request body is too large (limit 8 KB).' });
    }
    if (err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'invalid_json', message: 'Request body is not valid JSON.' });
    }
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) });
    }
    console.error('[error]', req.method, req.path, err);
    res.status(500).json({ error: 'internal_error', message: 'Something went wrong on the server.' });
  });

  return app;
}

/* ------------------------------------------------------------------ */
/* Start-up                                                            */
/* ------------------------------------------------------------------ */

async function main() {
  let config;
  try {
    config = loadConfig();
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }

  const store = createStore({ databaseUrl: config.databaseUrl, ssl: config.databaseSsl });
  await store.init();

  if (store.kind === 'memory') {
    console.warn('==================================================================');
    console.warn(' DEVELOPMENT MODE: using in-memory storage. Data is lost on restart.');
    console.warn(' Set DATABASE_URL to use PostgreSQL (required in production).');
    console.warn('==================================================================');
  } else {
    console.log('[db] PostgreSQL connected, schema ready.');
  }

  const app = createApp({ config, store });
  const server = app.listen(config.port, () => {
    console.log(`SENTINEL-3 listening on port ${config.port} (nodes: ${config.nodeIds.join(', ')})`);
  });

  const sweep = setInterval(() => {
    store
      .expireMessages({ ackTimeoutSec: config.ackTimeoutSec, queueTtlSec: config.queueTtlSec })
      .catch((e) => console.error('[sweep] failed:', e.message));
  }, 15_000);
  sweep.unref();

  const shutdown = (signal) => {
    console.log(`${signal} received, shutting down.`);
    clearInterval(sweep);
    server.close(async () => {
      await store.close().catch(() => {});
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

if (require.main === module) {
  main().catch((e) => {
    console.error('Failed to start:', e);
    process.exit(1);
  });
}

module.exports = { createApp, loadConfig };
