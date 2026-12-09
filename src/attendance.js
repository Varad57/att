'use strict';

const {
  sanitizeForExcel,
  formatInTimezone,
  exportRowsToBuffer
} = require('./excel');

function mapAttendanceRow(row) {
  return {
    date: String(row.attendance_date),
    time: String(row.attendance_time),
    name: String(row.name),
    latitude: Number(row.latitude),
    longitude: Number(row.longitude),
    distance: Number(row.distance_m),
    accuracy: Number(row.accuracy_m),
    deviceId: String(row.device_id),
    sessionId: String(row.session_id)
  };
}

/**
 * Create an attendance store backed by the Supabase `attendance` table.
 * Uniqueness per (attendance_date, device_id) is enforced atomically in Postgres.
 */
function createAttendanceStore(supabase, timezone) {
  async function init() {
    // Schema is managed via supabase/schema.sql
  }

  async function appendAttendanceIfAllowed(entry) {
    const now = entry.timestamp ? new Date(entry.timestamp) : new Date();
    const { date, time } = formatInTimezone(now, timezone);

    const payload = {
      attendance_date: date,
      attendance_time: time,
      name: sanitizeForExcel(entry.name),
      latitude: Number(entry.lat.toFixed(6)),
      longitude: Number(entry.lng.toFixed(6)),
      distance_m: Math.round(entry.distanceMeters),
      accuracy_m: Math.round(entry.accuracy),
      device_id: String(entry.deviceId),
      session_id: String(entry.sessionId)
    };

    const { data, error } = await supabase
      .from('attendance')
      .insert(payload)
      .select('*')
      .single();

    if (error) {
      if (error.code === '23505') {
        return { duplicate: true, date };
      }
      throw new Error(`Failed to record attendance: ${error.message}`);
    }

    return { duplicate: false, row: mapAttendanceRow(data) };
  }

  async function getRows({ date } = {}) {
    let query = supabase
      .from('attendance')
      .select('*')
      .order('id', { ascending: true });

    if (date) {
      query = query.eq('attendance_date', date);
    }

    const { data, error } = await query;
    if (error) {
      throw new Error(`Failed to fetch attendance rows: ${error.message}`);
    }
    return (data || []).map(mapAttendanceRow);
  }

  async function exportBuffer({ date } = {}) {
    const rows = await getRows({ date });
    return exportRowsToBuffer(rows);
  }

  return {
    init,
    appendAttendanceIfAllowed,
    getRows,
    exportBuffer
  };
}

module.exports = {
  createAttendanceStore
};
