'use strict';

const { ensureSchema } = require('./db');
const { EXAMPLE_ADMIN_PASSWORD } = require('./config');
const { hashPassword, verifyPasswordHash, computePasswordTag } = require('./auth');

const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const EMPLOYEE_PIN_PATTERN = /^\d{4}$/;

const DEFAULT_SHIFT_RULES = Object.freeze({
  expectedInTime: '10:00',
  lunchMinWindowMinutes: 60,
  standardShiftMinutes: 480,
  fullDayMinMinutes: 450,
  halfDayMinMinutes: 240,
  halfDayMaxMinutes: 300
});

function isValidLogoUrl(value) {
  if (value === '') {
    return true;
  }
  if (typeof value !== 'string' || value.length > 500) {
    return false;
  }
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function parseIntInRange(value, label, min, max) {
  const num = Number(value);
  if (!Number.isInteger(num) || num < min || num > max) {
    const err = new Error(`${label} must be a whole number between ${min} and ${max}`);
    err.statusCode = 400;
    throw err;
  }
  return num;
}

function sanitizeSettingsPayload(input, current) {
  const body = input && typeof input === 'object' ? input : {};
  const base = current || {
    companyName: 'Daily Attendance',
    logoUrl: '',
    employeeReportPin: '',
    ...DEFAULT_SHIFT_RULES
  };

  const companyName =
    body.companyName !== undefined
      ? String(body.companyName).trim().replace(/\s+/g, ' ')
      : base.companyName;
  if (companyName.length < 2 || companyName.length > 100) {
    const err = new Error('Company Name must be 2 to 100 characters');
    err.statusCode = 400;
    throw err;
  }

  const logoUrl =
    body.logoUrl !== undefined ? String(body.logoUrl).trim() : base.logoUrl || '';
  if (!isValidLogoUrl(logoUrl)) {
    const err = new Error('Logo URL must be empty or a valid http/https image URL (max 500 chars)');
    err.statusCode = 400;
    throw err;
  }

  const expectedInTime =
    body.expectedInTime !== undefined
      ? String(body.expectedInTime).trim()
      : base.expectedInTime;
  if (!TIME_PATTERN.test(expectedInTime)) {
    const err = new Error('Expected In Time must use HH:MM 24-hour format (e.g. 10:00)');
    err.statusCode = 400;
    throw err;
  }

  const lunchMinWindowMinutes = parseIntInRange(
    body.lunchMinWindowMinutes !== undefined
      ? body.lunchMinWindowMinutes
      : base.lunchMinWindowMinutes,
    'Lunch Minimum Window (min)',
    0,
    240
  );
  const standardShiftMinutes = parseIntInRange(
    body.standardShiftMinutes !== undefined
      ? body.standardShiftMinutes
      : base.standardShiftMinutes,
    'Standard Shift (min)',
    60,
    1440
  );
  const fullDayMinMinutes = parseIntInRange(
    body.fullDayMinMinutes !== undefined ? body.fullDayMinMinutes : base.fullDayMinMinutes,
    'Full Day Minimum (min)',
    60,
    1440
  );
  const halfDayMinMinutes = parseIntInRange(
    body.halfDayMinMinutes !== undefined ? body.halfDayMinMinutes : base.halfDayMinMinutes,
    'Half Day Minimum (min)',
    30,
    1439
  );
  const halfDayMaxMinutes = parseIntInRange(
    body.halfDayMaxMinutes !== undefined ? body.halfDayMaxMinutes : base.halfDayMaxMinutes,
    'Half Day Maximum (min)',
    30,
    1439
  );

  if (halfDayMinMinutes > halfDayMaxMinutes) {
    const err = new Error('Half Day Minimum cannot be greater than Half Day Maximum');
    err.statusCode = 400;
    throw err;
  }
  if (halfDayMaxMinutes >= fullDayMinMinutes) {
    const err = new Error('Half Day Maximum must be less than Full Day Minimum');
    err.statusCode = 400;
    throw err;
  }

  const employeeReportPin =
    body.employeeReportPin !== undefined
      ? String(body.employeeReportPin).trim()
      : base.employeeReportPin || '';
  if (employeeReportPin !== '' && !EMPLOYEE_PIN_PATTERN.test(employeeReportPin)) {
    const err = new Error('Employee Report PIN must be exactly 4 digits (or empty to disable)');
    err.statusCode = 400;
    throw err;
  }

  return {
    companyName,
    logoUrl,
    expectedInTime,
    lunchMinWindowMinutes,
    standardShiftMinutes,
    fullDayMinMinutes,
    halfDayMinMinutes,
    halfDayMaxMinutes,
    employeeReportPin
  };
}

function mapSettingsRow(row) {
  return {
    companyName: String(row.company_name || 'Daily Attendance'),
    logoUrl: String(row.logo_url || ''),
    expectedInTime: String(row.expected_in_time || DEFAULT_SHIFT_RULES.expectedInTime),
    lunchMinWindowMinutes: Number(row.lunch_min_window_min),
    standardShiftMinutes: Number(row.standard_shift_min),
    fullDayMinMinutes: Number(row.full_day_min_min),
    halfDayMinMinutes: Number(row.half_day_min_min),
    halfDayMaxMinutes: Number(row.half_day_max_min),
    employeeReportPin: String(row.employee_report_pin || '')
  };
}

/**
 * Create a settings store backed by the MySQL `company_settings` singleton row (id = 1).
 */
function createSettingsStore(db, config) {
  let seedPromise = null;

  async function ensureSeeded() {
    if (seedPromise) {
      return seedPromise;
    }
    seedPromise = (async () => {
      await ensureSchema(db);
      const [rows] = await db.query(
        'SELECT * FROM company_settings WHERE id = 1 LIMIT 1'
      );
      if (rows.length === 0) {
        const passwordHash = hashPassword(config.adminPassword);
        await db.query(
          `INSERT INTO company_settings
            (id, company_name, logo_url, expected_in_time, lunch_min_window_min, standard_shift_min, full_day_min_min, half_day_min_min, half_day_max_min, admin_password_hash)
           VALUES (1, ?, '', ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE id = id`,
          [
            config.companyName || 'Daily Attendance',
            DEFAULT_SHIFT_RULES.expectedInTime,
            DEFAULT_SHIFT_RULES.lunchMinWindowMinutes,
            DEFAULT_SHIFT_RULES.standardShiftMinutes,
            DEFAULT_SHIFT_RULES.fullDayMinMinutes,
            DEFAULT_SHIFT_RULES.halfDayMinMinutes,
            DEFAULT_SHIFT_RULES.halfDayMaxMinutes,
            passwordHash
          ]
        );
      } else if (!rows[0].admin_password_hash) {
        const passwordHash = hashPassword(config.adminPassword);
        await db.query(
          'UPDATE company_settings SET admin_password_hash = ? WHERE id = 1',
          [passwordHash]
        );
      }
    })().catch((err) => {
      seedPromise = null;
      throw err;
    });
    return seedPromise;
  }

  async function init() {
    await ensureSeeded();
  }

  async function getRawRow() {
    await ensureSeeded();
    const [rows] = await db.query(
      'SELECT * FROM company_settings WHERE id = 1 LIMIT 1'
    );
    return rows[0];
  }

  async function getSettings() {
    const row = await getRawRow();
    return mapSettingsRow(row);
  }

  async function updateSettings(input) {
    const current = await getSettings();
    const next = sanitizeSettingsPayload(input, current);
    await db.query(
      `UPDATE company_settings
       SET company_name = ?,
           logo_url = ?,
           expected_in_time = ?,
           lunch_min_window_min = ?,
           standard_shift_min = ?,
           full_day_min_min = ?,
           half_day_min_min = ?,
           half_day_max_min = ?,
           employee_report_pin = ?
       WHERE id = 1`,
      [
        next.companyName,
        next.logoUrl,
        next.expectedInTime,
        next.lunchMinWindowMinutes,
        next.standardShiftMinutes,
        next.fullDayMinMinutes,
        next.halfDayMinMinutes,
        next.halfDayMaxMinutes,
        next.employeeReportPin
      ]
    );
    return getSettings();
  }

  async function verifyAdminPassword(candidate) {
    const row = await getRawRow();
    const storedHash = String(row.admin_password_hash || '');
    const ok = verifyPasswordHash(candidate, storedHash);
    return {
      ok,
      passwordTag: computePasswordTag(storedHash)
    };
  }

  async function getPasswordTag() {
    const row = await getRawRow();
    return computePasswordTag(String(row.admin_password_hash || ''));
  }

  async function changeAdminPassword(currentPassword, newPassword) {
    if (typeof currentPassword !== 'string' || !currentPassword) {
      const err = new Error('Current password is required');
      err.statusCode = 400;
      throw err;
    }
    const { ok } = await verifyAdminPassword(currentPassword);
    if (!ok) {
      const err = new Error('Current password is incorrect');
      err.statusCode = 401;
      throw err;
    }
    if (
      typeof newPassword !== 'string' ||
      newPassword.length < 6 ||
      newPassword.length > 128
    ) {
      const err = new Error('New password must be 6 to 128 characters');
      err.statusCode = 400;
      throw err;
    }
    if (newPassword === EXAMPLE_ADMIN_PASSWORD) {
      const err = new Error('Please choose a strong non-example password');
      err.statusCode = 400;
      throw err;
    }
    if (newPassword === currentPassword) {
      const err = new Error('New password must be different from current password');
      err.statusCode = 400;
      throw err;
    }

    const nextHash = hashPassword(newPassword);
    await db.query(
      'UPDATE company_settings SET admin_password_hash = ? WHERE id = 1',
      [nextHash]
    );
    return {
      ok: true,
      passwordTag: computePasswordTag(nextHash)
    };
  }

  return {
    init,
    getSettings,
    updateSettings,
    verifyAdminPassword,
    getPasswordTag,
    changeAdminPassword
  };
}

module.exports = {
  DEFAULT_SHIFT_RULES,
  isValidLogoUrl,
  sanitizeSettingsPayload,
  createSettingsStore
};
