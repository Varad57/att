'use strict';

const {
  sanitizeForExcel,
  formatInTimezone,
  exportRowsToBuffer,
  exportMonthlyWorkbookToBuffer
} = require('./excel');
const { getMonthRange } = require('./holidays');

const PUNCH_SEQUENCE = ['in-time', 'lunch-out-time', 'lunch-in-time', 'out-time'];
const PUNCH_TYPES = PUNCH_SEQUENCE;

const PUNCH_LABELS = {
  'in-time': 'In Time',
  'out-time': 'Out Time',
  'lunch-out-time': 'Lunch Out Time',
  'lunch-in-time': 'Lunch In Time'
};

function getNextRequiredPunchType(markedTypes) {
  const set = new Set(Array.isArray(markedTypes) ? markedTypes : []);
  return PUNCH_SEQUENCE.find((type) => !set.has(type)) || null;
}

function normalizeName(name) {
  return String(name ?? '')
    .replace(/^'/, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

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
    sessionId: String(row.session_id)
  };
}

/**
 * Create an attendance store backed by the Supabase `attendance` table.
 * Enforces each punch_type once per device per day (up to maxDaily = 4 per day).
 */
function createAttendanceStore(supabase, timezone) {
  async function init() {
    // Schema is managed via supabase/schema.sql
  }

  async function appendAttendanceIfAllowed(entry) {
    const now = entry.timestamp ? new Date(entry.timestamp) : new Date();
    const { date, time } = formatInTimezone(now, timezone);
    const deviceId = String(entry.deviceId);
    const punchType = String(entry.punchType || 'in-time');
    const normalizedEntryName = normalizeName(entry.name);
    const maxDaily =
      typeof entry.maxDaily === 'number' && entry.maxDaily > 0 ? entry.maxDaily : 4;

    const { data: existingRows, error: countError } = await supabase
      .from('attendance')
      .select('id, device_id, punch_type, name')
      .eq('attendance_date', date);

    if (countError) {
      throw new Error(`Failed to check daily attendance count: ${countError.message}`);
    }

    const allToday = Array.isArray(existingRows) ? existingRows : [];
    const cookieTypes = Array.isArray(entry.cookieTypes) ? entry.cookieTypes : [];
    const rowsForDevice = allToday.filter((r) => r.device_id === deviceId);
    const combinedDeviceTypes = PUNCH_SEQUENCE.filter(
      (t) => cookieTypes.includes(t) || rowsForDevice.some((r) => r.punch_type === t)
    );
    const expectedForDevice = getNextRequiredPunchType(combinedDeviceTypes);

    function reject(extra) {
      return {
        limitReached: false,
        duplicateType: false,
        duplicateName: false,
        limitReachedForName: false,
        outOfSequence: false,
        outOfSequenceForName: false,
        date,
        punchType,
        ...extra
      };
    }

    if (combinedDeviceTypes.includes(punchType)) {
      return reject({ duplicateType: true, expectedType: expectedForDevice });
    }
    if (combinedDeviceTypes.length >= maxDaily) {
      return reject({ limitReached: true, expectedType: null });
    }

    const rowsForName = allToday.filter((r) => normalizeName(r.name) === normalizedEntryName);
    const nameTypes = rowsForName.map((r) => r.punch_type);
    const expectedForName = getNextRequiredPunchType(nameTypes);
    if (nameTypes.includes(punchType)) {
      return reject({
        duplicateName: true,
        name: entry.name,
        expectedType: expectedForName
      });
    }
    if (rowsForName.length >= maxDaily) {
      return reject({
        limitReachedForName: true,
        name: entry.name,
        expectedType: null
      });
    }
    if (expectedForName && punchType !== expectedForName) {
      return reject({
        outOfSequenceForName: true,
        expectedType: expectedForName,
        recordedTypes: PUNCH_SEQUENCE.filter((t) => nameTypes.includes(t)),
        name: entry.name
      });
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
      session_id: String(entry.sessionId)
    };

    const { data, error } = await supabase
      .from('attendance')
      .insert(payload)
      .select('*')
      .single();

    if (error) {
      if (error.code === '23505') {
        throw new Error(
          'Database constraint attendance_unique_device_per_day is still active; run ALTER TABLE in supabase/schema.sql'
        );
      }
      throw new Error(`Failed to record attendance: ${error.message}`);
    }

    const recordedTypes = PUNCH_SEQUENCE.filter(
      (t) => combinedDeviceTypes.includes(t) || t === punchType
    );

    return {
      limitReached: false,
      duplicateType: false,
      duplicateName: false,
      limitReachedForName: false,
      outOfSequence: false,
      outOfSequenceForName: false,
      recordedTypes,
      row: mapAttendanceRow(data)
    };
  }

  async function getDevicePunchTypes(deviceId, date) {
    if (!deviceId) {
      return [];
    }
    const targetDate = date || formatInTimezone(new Date(), timezone).date;
    const { data, error } = await supabase
      .from('attendance')
      .select('punch_type')
      .eq('attendance_date', targetDate)
      .eq('device_id', String(deviceId));

    if (error) {
      throw new Error(`Failed to fetch device attendance status: ${error.message}`);
    }
    const set = new Set((data || []).map((r) => r.punch_type));
    return PUNCH_SEQUENCE.filter((type) => set.has(type));
  }

  async function getRows({ date, month, punchType } = {}) {
    let query = supabase
      .from('attendance')
      .select('*')
      .order('id', { ascending: true });

    if (date) {
      query = query.eq('attendance_date', date);
    } else if (month) {
      const { startDate, endDate } = getMonthRange(month);
      query = query.gte('attendance_date', startDate).lte('attendance_date', endDate);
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

  async function exportMonthlyBuffer({ month, holidays, punchType } = {}) {
    const { monthStr, daysInMonth } = getMonthRange(month);
    const rows = await getRows({ month: monthStr, punchType });
    return exportMonthlyWorkbookToBuffer({
      monthStr,
      daysInMonth,
      rows,
      holidays: holidays || [],
      punchType
    });
  }

  return {
    init,
    appendAttendanceIfAllowed,
    getDevicePunchTypes,
    getRows,
    exportBuffer,
    exportMonthlyBuffer
  };
}

module.exports = {
  PUNCH_SEQUENCE,
  PUNCH_TYPES,
  PUNCH_LABELS,
  getNextRequiredPunchType,
  normalizeName,
  createAttendanceStore
};
