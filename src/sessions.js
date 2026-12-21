'use strict';

const crypto = require('crypto');

const ALWAYS_OPEN_MINUTES = 52560000; // 100 years in minutes
const ALWAYS_OPEN_MS = 100 * 365 * 24 * 60 * 60 * 1000;
const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;

function mapSessionRow(row) {
  if (!row) {
    return null;
  }
  return {
    id: row.id,
    secret: row.secret,
    startedAt: row.started_at,
    endsAt: row.ends_at,
    minutes: Number(row.minutes),
    lat: Number(row.lat),
    lng: Number(row.lng),
    radius: Number(row.radius),
    endedEarlyAt: row.ended_early_at || null
  };
}

/**
 * Create a session store backed by the Supabase `sessions` table.
 */
function createSessionStore(supabase) {
  function isOpen(session, nowMs = Date.now()) {
    if (!session || session.endedEarlyAt) {
      return false;
    }
    const endsAtMs = Date.parse(session.endsAt);
    return Number.isFinite(endsAtMs) && nowMs < endsAtMs;
  }

  async function init() {
    // Schema is managed via supabase/schema.sql
  }

  async function getActiveSession(nowMs = Date.now()) {
    const nowIso = new Date(nowMs).toISOString();
    const { data, error } = await supabase
      .from('sessions')
      .select('*')
      .is('ended_early_at', null)
      .gt('ends_at', nowIso)
      .order('started_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to fetch active session: ${error.message}`);
    }
    return mapSessionRow(data);
  }

  async function getSessionById(id) {
    if (!id || typeof id !== 'string') {
      return null;
    }
    const { data, error } = await supabase
      .from('sessions')
      .select('*')
      .eq('id', id)
      .maybeSingle();

    if (error) {
      throw new Error(`Failed to fetch session: ${error.message}`);
    }
    return mapSessionRow(data);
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

    const row = {
      id: crypto.randomBytes(12).toString('hex'),
      secret: crypto.randomBytes(32).toString('hex'),
      started_at: new Date(nowMs).toISOString(),
      ends_at: new Date(nowMs + durationMs).toISOString(),
      minutes,
      lat,
      lng,
      radius,
      ended_early_at: null
    };

    const { data, error } = await supabase
      .from('sessions')
      .insert(row)
      .select('*')
      .single();

    if (error) {
      throw new Error(`Failed to start session: ${error.message}`);
    }
    return mapSessionRow(data);
  }

  /**
   * Ensure an always-open session exists (auto-creating or extending an existing active session).
   */
  async function ensureActiveSession({ lat, lng, radius }, nowMs = Date.now()) {
    const existing = await getActiveSession(nowMs);
    if (existing) {
      const remainingMs = Date.parse(existing.endsAt) - nowMs;
      if (remainingMs < ONE_YEAR_MS) {
        const { data, error } = await supabase
          .from('sessions')
          .update({
            ends_at: new Date(nowMs + ALWAYS_OPEN_MS).toISOString(),
            minutes: ALWAYS_OPEN_MINUTES
          })
          .eq('id', existing.id)
          .select('*')
          .single();

        if (error) {
          throw new Error(`Failed to extend session: ${error.message}`);
        }
        return mapSessionRow(data);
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
      const { data: lastRow, error: lastErr } = await supabase
        .from('sessions')
        .select('*')
        .order('started_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (lastErr) {
        throw new Error(`Failed to fetch previous session: ${lastErr.message}`);
      }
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
      const { data, error } = await supabase
        .from('sessions')
        .update({
          lat,
          lng,
          radius,
          ends_at: new Date(nowMs + ALWAYS_OPEN_MS).toISOString(),
          minutes: ALWAYS_OPEN_MINUTES
        })
        .is('ended_early_at', null)
        .select('*');

      if (error) {
        throw new Error(`Failed to update settings: ${error.message}`);
      }
      const rows = Array.isArray(data) ? data : [data];
      const updated = rows.find((r) => r && r.id === existing.id) || rows[0];
      return mapSessionRow(updated);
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

    const endedAt = new Date().toISOString();
    const { data, error } = await supabase
      .from('sessions')
      .update({ ended_early_at: endedAt })
      .eq('id', id)
      .select('*')
      .single();

    if (error) {
      throw new Error(`Failed to end session: ${error.message}`);
    }
    return mapSessionRow(data);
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
