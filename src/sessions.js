'use strict';

const crypto = require('crypto');
const { ensureSchema, toMysqlDateTime, fromMysqlDateTime } = require('./db');

const ALWAYS_OPEN_MINUTES = 52560000; // 100 years in minutes
const ALWAYS_OPEN_MS = 100 * 365 * 24 * 60 * 60 * 1000;
const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;

function mapSessionRow(row) {
  if (!row) {
    return null;
  }
  return {
    id: String(row.id),
    secret: String(row.secret),
    startedAt: fromMysqlDateTime(row.started_at),
    endsAt: fromMysqlDateTime(row.ends_at),
    minutes: Number(row.minutes),
    lat: Number(row.lat),
    lng: Number(row.lng),
    radius: Number(row.radius),
    endedEarlyAt: fromMysqlDateTime(row.ended_early_at)
  };
}

/**
 * Create a session store backed by the MySQL `sessions` table.
 */
function createSessionStore(db) {
  function isOpen(session, nowMs = Date.now()) {
    if (!session || session.endedEarlyAt) {
      return false;
    }
    const endsAtMs = Date.parse(session.endsAt);
    return Number.isFinite(endsAtMs) && nowMs < endsAtMs;
  }

  async function init() {
    await ensureSchema(db);
  }

  async function getActiveSession(nowMs = Date.now()) {
    const [rows] = await db.query(
      'SELECT * FROM sessions WHERE ended_early_at IS NULL AND ends_at > ? ORDER BY started_at DESC LIMIT 1',
      [toMysqlDateTime(nowMs)]
    );
    return mapSessionRow(rows[0] || null);
  }

  async function getSessionById(id) {
    if (!id || typeof id !== 'string') {
      return null;
    }
    const [rows] = await db.query('SELECT * FROM sessions WHERE id = ? LIMIT 1', [id]);
    return mapSessionRow(rows[0] || null);
  }

  async function startSession({ minutes = ALWAYS_OPEN_MINUTES, lat, lng, radius }) {
    const nowMs = Date.now();
    const existing = await getActiveSession(nowMs);
    if (existing) {
      const err = new Error('An attendance session is already active');
      err.statusCode = 409;
      throw err;
    }

    const durationMs =
      minutes === ALWAYS_OPEN_MINUTES ? ALWAYS_OPEN_MS : minutes * 60 * 1000;

    const id = crypto.randomBytes(12).toString('hex');
    const secret = crypto.randomBytes(32).toString('hex');
    const startedAtSql = toMysqlDateTime(nowMs);
    const endsAtSql = toMysqlDateTime(nowMs + durationMs);

    await db.query(
      'INSERT INTO sessions (id, secret, started_at, ends_at, minutes, lat, lng, radius, ended_early_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)',
      [id, secret, startedAtSql, endsAtSql, minutes, lat, lng, radius]
    );

    return getSessionById(id);
  }

  /**
   * Ensure an always-open session exists (auto-creating or extending an existing active session).
   */
  async function ensureActiveSession({ lat, lng, radius }, nowMs = Date.now()) {
    const existing = await getActiveSession(nowMs);
    if (existing) {
      const remainingMs = Date.parse(existing.endsAt) - nowMs;
      if (remainingMs < ONE_YEAR_MS) {
        await db.query(
          'UPDATE sessions SET ends_at = ?, minutes = ? WHERE id = ?',
          [toMysqlDateTime(nowMs + ALWAYS_OPEN_MS), ALWAYS_OPEN_MINUTES, existing.id]
        );
        return getSessionById(existing.id);
      }
      return existing;
    }

    let effectiveLat = lat;
    let effectiveLng = lng;
    let effectiveRadius = radius;

    if (
      typeof effectiveLat !== 'number' ||
      typeof effectiveLng !== 'number' ||
      !Number.isFinite(effectiveLat) ||
      !Number.isFinite(effectiveLng)
    ) {
      const [lastRows] = await db.query(
        'SELECT * FROM sessions ORDER BY started_at DESC LIMIT 1'
      );
      const lastRow = lastRows[0];
      if (!lastRow) {
        return null;
      }
      effectiveLat = Number(lastRow.lat);
      effectiveLng = Number(lastRow.lng);
      effectiveRadius = Number(lastRow.radius);
    }

    return startSession({
      minutes: ALWAYS_OPEN_MINUTES,
      lat: effectiveLat,
      lng: effectiveLng,
      radius:
        typeof effectiveRadius === 'number' &&
        Number.isFinite(effectiveRadius) &&
        effectiveRadius > 0
          ? effectiveRadius
          : 100
    });
  }

  /**
   * Update office location and radius on all open sessions (or create one if missing).
   */
  async function upsertAlwaysOpenSettings({ lat, lng, radius }, nowMs = Date.now()) {
    const existing = await getActiveSession(nowMs);
    if (existing) {
      await db.query(
        'UPDATE sessions SET lat = ?, lng = ?, radius = ?, ends_at = ?, minutes = ? WHERE ended_early_at IS NULL',
        [lat, lng, radius, toMysqlDateTime(nowMs + ALWAYS_OPEN_MS), ALWAYS_OPEN_MINUTES]
      );
      return getSessionById(existing.id);
    }

    return startSession({
      minutes: ALWAYS_OPEN_MINUTES,
      lat,
      lng,
      radius
    });
  }

  async function endSession(id) {
    const existing = await getSessionById(id);
    if (!existing) {
      const err = new Error('Session not found');
      err.statusCode = 404;
      throw err;
    }
    if (existing.endedEarlyAt) {
      return existing;
    }

    await db.query('UPDATE sessions SET ended_early_at = ? WHERE id = ?', [
      toMysqlDateTime(Date.now()),
      id
    ]);
    return getSessionById(id);
  }

  return {
    init,
    isOpen,
    getActiveSession,
    getSessionById,
    startSession,
    ensureActiveSession,
    upsertAlwaysOpenSettings,
    endSession
  };
}

module.exports = {
  ALWAYS_OPEN_MINUTES,
  createSessionStore
};
