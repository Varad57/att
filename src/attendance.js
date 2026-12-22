'use strict';

const {
  sanitizeForExcel,
  formatInTimezone,
  exportRowsToBuffer
} = require('./excel');

const PUNCH_TYPES = ['in-time', 'out-time', 'lunch-out-time', 'lunch-in-time'];

const PUNCH_LABELS = {
  'in-time': 'In Time',
  'out-time': 'Out Time',
  'lunch-out-time': 'Lunch Out Time',
  'lunch-in-time': 'Lunch In Time'
};

function mapAttendanceRow(row) {
  return {
    date: String(row.attendance_date),
    time: String(row.attendance_time),
    punchType: String(row.punch_type || 'in-time'),
    name: String(row.name),
    latitude: Number(row.latitude),
    longitude: Number(row.longitude),
    distance: Number(row.distance_m),
    accuracy: Number(row.accuracy_m),
    deviceId: String(row.device_id),
    employeeId: row.employee_id ? String(row.employee_id) : null,
    sessionId: String(row.session_id)
  };
}

/**
 * Create an attendance store backed by the Supabase `attendance` table.
 * Enforces each punch_type once per employee (or device) per day in `timezone`.
 */
function createAttendanceStore(supabase, timezone) {
  async function init() {
    // Schema is managed via supabase/schema.sql
  }

  async function appendAttendanceIfAllowed(entry) {
    const now = entry.timestamp ? new Date(entry.timestamp) : new Date();
    const { date, time } = formatInTimezone(now, timezone);
    const deviceId = String(entry.deviceId);
    const employeeId = entry.employeeId ? String(entry.employeeId) : null;
    const punchType = String(entry.punchType || 'in-time');
    const maxDaily =
      typeof entry.maxDaily === 'number' && entry.maxDaily > 0 ? entry.maxDaily : 4;

    let countQuery = supabase
      .from('attendance')
      .select('id, punch_type')
      .eq('attendance_date', date);

    if (employeeId) {
      countQuery = countQuery.eq('employee_id', employeeId);
    } else {
      countQuery = countQuery.eq('device_id', deviceId);
    }

    const { data: existingRows, error: countError } = await countQuery;

    if (countError) {
      throw new Error(`Failed to check daily attendance count: ${countError.message}`);
    }

    const rowsToday = Array.isArray(existingRows) ? existingRows : [];
    if (rowsToday.some((r) => r.punch_type === punchType)) {
      return { duplicateType: true, date, punchType };
    }
    if (rowsToday.length >= maxDaily) {
      return { limitReached: true, date, count: rowsToday.length };
    }

    const payload = {
      attendance_date: date,
      attendance_time: time,
      punch_type: punchType,
      name: sanitizeForExcel(entry.name),
      latitude: Number(entry.lat.toFixed(6)),
      longitude: Number(entry.lng.toFixed(6)),
      distance_m: Math.round(entry.distanceMeters),
      accuracy_m: Math.round(entry.accuracy),
      device_id: deviceId,
      employee_id: employeeId,
      session_id: String(entry.sessionId)
    };

    const { data, error } = await supabase
      .from('attendance')
      .insert(payload)
      .select('*')
      .single();

    if (error) {
      if (error.code === '23505') {
        return { duplicateType: true, date, punchType };
      }
      throw new Error(`Failed to record attendance: ${error.message}`);
    }

    const recordedTypes = [...new Set([...rowsToday.map((r) => r.punch_type), punchType])];

    return {
      limitReached: false,
      duplicateType: false,
      recordedTypes,
      row: mapAttendanceRow(data)
    };
  }

  async function getRows({ date, punchType } = {}) {
    let query = supabase
      .from('attendance')
      .select('*')
      .order('id', { ascending: true });

    if (date) {
      query = query.eq('attendance_date', date);
    }
    if (punchType) {
      query = query.eq('punch_type', punchType);
    }

    const { data, error } = await query;
    if (error) {
      throw new Error(`Failed to fetch attendance rows: ${error.message}`);
    }
    return (data || []).map(mapAttendanceRow);
  }

  async function exportBuffer({ date, punchType } = {}) {
    const rows = await getRows({ date, punchType });
    return exportRowsToBuffer(rows, { punchType });
  }

  return {
    init,
    appendAttendanceIfAllowed,
    getRows,
    exportBuffer
  };
}

module.exports = {
  PUNCH_TYPES,
  PUNCH_LABELS,
  createAttendanceStore
};
