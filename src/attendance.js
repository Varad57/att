'use strict';

const { ensureSchema, withTransaction } = require('./db');
const {
  sanitizeForExcel,
  normalizeEmployeeKey,
  formatInTimezone,
  exportRowsToBuffer,
  exportMonthlyWorkbookToBuffer
} = require('./excel');
const { getMonthRange } = require('./holidays');

const PUNCH_SEQUENCE = ['in-time', 'lunch-out-time', 'lunch-in-time', 'out-time'];
const HALF_DAY_SEQUENCE = ['in-time', 'out-time'];
const PUNCH_TYPES = PUNCH_SEQUENCE;

const PUNCH_LABELS = {
  'in-time': 'In Time',
  'out-time': 'Out Time',
  'lunch-out-time': 'Lunch Out Time',
  'lunch-in-time': 'Lunch In Time'
};

function getNextRequiredPunchType(markedTypes, dayMode = 'full') {
  const set = new Set(Array.isArray(markedTypes) ? markedTypes : []);
  if (set.has('out-time')) {
    return null;
  }
  const sequence =
    dayMode === 'half' && !set.has('lunch-out-time') && !set.has('lunch-in-time')
      ? HALF_DAY_SEQUENCE
      : PUNCH_SEQUENCE;
  return sequence.find((type) => !set.has(type)) || null;
}

const normalizeName = normalizeEmployeeKey;

function normalizeDateString(value) {
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  return String(value).slice(0, 10);
}

function mapAttendanceRow(row) {
  return {
    date: normalizeDateString(row.attendance_date),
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
 * Create an attendance store backed by the MySQL `attendance` table.
 * Enforces sequential punch order and daily device/employee uniqueness atomically.
 */
function createAttendanceStore(db, timezone) {
  async function init() {
    await ensureSchema(db);
  }

  async function appendAttendanceIfAllowed(entry) {
    const now = entry.timestamp ? new Date(entry.timestamp) : new Date();
    const { date, time } = formatInTimezone(now, timezone);
    const deviceId = String(entry.deviceId);
    const punchType = String(entry.punchType || 'in-time');
    const normalizedEntryName = normalizeName(entry.name);
    const maxDaily =
      typeof entry.maxDaily === 'number' && entry.maxDaily > 0 ? entry.maxDaily : 4;
    const cookieTypes = Array.isArray(entry.cookieTypes) ? entry.cookieTypes : [];
    const dayMode = entry.dayMode === 'half' ? 'half' : 'full';

    return withTransaction(db, async (conn) => {
      const [existingRows] = await conn.query(
        'SELECT id, device_id, punch_type, name, name_key FROM attendance WHERE attendance_date = ? FOR UPDATE',
        [date]
      );

      const allToday = Array.isArray(existingRows) ? existingRows : [];
      const rowsForDevice = allToday.filter((r) => r.device_id === deviceId);
      const combinedDeviceTypes = PUNCH_SEQUENCE.filter(
        (t) => cookieTypes.includes(t) || rowsForDevice.some((r) => r.punch_type === t)
      );
      const expectedForDevice = getNextRequiredPunchType(combinedDeviceTypes, dayMode);

      function reject(extra) {
        return {
          limitReached: false,
          duplicateType: false,
          duplicateName: false,
          limitReachedForName: false,
          outOfSequence: false,
          outOfSequenceForName: false,
          dayCompleted: false,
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
      if (combinedDeviceTypes.includes('out-time')) {
        return reject({ dayCompleted: true, expectedType: null });
      }

      const rowsForName = allToday.filter(
        (r) => (r.name_key || normalizeName(r.name)) === normalizedEntryName
      );
      const nameTypes = rowsForName.map((r) => r.punch_type);
      const expectedForName = getNextRequiredPunchType(nameTypes, dayMode);
      if (nameTypes.includes(punchType)) {
        return reject({
          duplicateName: true,
          name: entry.name,
          expectedType: expectedForName
        });
      }
      if (nameTypes.includes('out-time')) {
        return reject({
          dayCompleted: true,
          name: entry.name,
          expectedType: null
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

      const sanitizedName = sanitizeForExcel(entry.name);
      const lat = Number(entry.lat.toFixed(6));
      const lng = Number(entry.lng.toFixed(6));
      const distanceM = Math.round(entry.distanceMeters);
      const accuracyM = Math.round(entry.accuracy);
      const sessionId = String(entry.sessionId);

      let insertResult;
      try {
        [insertResult] = await conn.query(
          `INSERT INTO attendance
            (attendance_date, attendance_time, punch_type, name, name_key, latitude, longitude, distance_m, accuracy_m, device_id, session_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            date,
            time,
            punchType,
            sanitizedName,
            normalizedEntryName,
            lat,
            lng,
            distanceM,
            accuracyM,
            deviceId,
            sessionId
          ]
        );
      } catch (err) {
        if (err && (err.code === 'ER_DUP_ENTRY' || err.errno === 1062)) {
          if (/uniq_attendance_name_punch_day/i.test(err.message || '')) {
            return reject({
              duplicateName: true,
              name: entry.name,
              expectedType: expectedForName
            });
          }
          return reject({ duplicateType: true, expectedType: expectedForDevice });
        }
        throw err;
      }

      const [insertedRows] = await conn.query(
        'SELECT * FROM attendance WHERE id = ? LIMIT 1',
        [insertResult.insertId]
      );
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
        row: mapAttendanceRow(insertedRows[0])
      };
    });
  }

  async function getDevicePunchTypes(deviceId, date) {
    if (!deviceId) {
      return [];
    }
    const targetDate = date || formatInTimezone(new Date(), timezone).date;
    const [rows] = await db.query(
      'SELECT punch_type FROM attendance WHERE attendance_date = ? AND device_id = ?',
      [targetDate, String(deviceId)]
    );
    const set = new Set((rows || []).map((r) => r.punch_type));
    return PUNCH_SEQUENCE.filter((type) => set.has(type));
  }

  async function getRows({ date, month, punchType } = {}) {
    const conditions = [];
    const params = [];

    if (date) {
      conditions.push('attendance_date = ?');
      params.push(date);
    } else if (month) {
      const { startDate, endDate } = getMonthRange(month);
      conditions.push('attendance_date >= ? AND attendance_date <= ?');
      params.push(startDate, endDate);
    }
    if (punchType) {
      conditions.push('punch_type = ?');
      params.push(punchType);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const [rows] = await db.query(
      `SELECT * FROM attendance ${whereClause} ORDER BY id ASC`,
      params
    );
    return (rows || []).map(mapAttendanceRow);
  }

  async function exportBuffer({ date, punchType, rules, companyName } = {}) {
    const rows = await getRows({ date, punchType });
    return exportRowsToBuffer(rows, { punchType, rules, companyName });
  }

  async function exportMonthlyBuffer({
    month,
    holidays,
    punchType,
    rules,
    companyName,
    registeredEmployees,
    previousCarryMap
  } = {}) {
    const { monthStr, daysInMonth } = getMonthRange(month);
    const rows = await getRows({ month: monthStr, punchType });
    return exportMonthlyWorkbookToBuffer({
      monthStr,
      daysInMonth,
      rows,
      holidays: holidays || [],
      punchType,
      rules,
      companyName,
      registeredEmployees,
      previousCarryMap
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
  HALF_DAY_SEQUENCE,
  PUNCH_TYPES,
  PUNCH_LABELS,
  getNextRequiredPunchType,
  normalizeName,
  createAttendanceStore
};
