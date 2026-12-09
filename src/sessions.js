'use strict';

const crypto = require('crypto');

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

  async function startSession({ minutes, lat, lng, radius }) {
    const nowMs = Date.now();
    const existing = await getActiveSession(nowMs);
    if (existing) {
      const err = new Error('An attendance session is already active');
      err.statusCode = 409;
      throw err;
    }

    const row = {
      id: crypto.randomBytes(12).toString('hex'),
      secret: crypto.randomBytes(32).toString('hex'),
      started_at: new Date(nowMs).toISOString(),
      ends_at: new Date(nowMs + minutes * 60 * 1000).toISOString(),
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
    endSession
  };
}

module.exports = {
  createSessionStore
};
