'use strict';

const crypto = require('crypto');
const { ensureSchema } = require('./db');
const { normalizeEmployeeKey } = require('./excel');
const { constantTimeEqual } = require('./token');

const NAME_PATTERN = /^[\p{L}\p{M} .'-]+$/u;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PIN_PATTERN = /^\d{4}$/;

function cleanDisplayName(name) {
  return String(name ?? '')
    .trim()
    .replace(/\s+/g, ' ');
}

function isValidEmployeeName(name) {
  const cleaned = cleanDisplayName(name);
  return cleaned.length >= 2 && cleaned.length <= 60 && NAME_PATTERN.test(cleaned);
}

function cleanEmail(email) {
  return String(email ?? '').trim().toLowerCase();
}

function isValidEmail(email) {
  const cleaned = cleanEmail(email);
  if (!cleaned) {
    return true;
  }
  return cleaned.length <= 160 && EMAIL_PATTERN.test(cleaned);
}

function isValidPin(pin) {
  return PIN_PATTERN.test(String(pin ?? '').trim());
}

function parseMonthlySalary(val) {
  if (val === undefined || val === null || val === '') {
    return 0;
  }
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0 || num > 100000000) {
    const err = new Error('Monthly salary must be a valid amount between 0 and 100000000');
    err.statusCode = 400;
    throw err;
  }
  return Number(num.toFixed(2));
}

function generateReportToken() {
  return crypto.randomBytes(24).toString('hex');
}

function parseEmployeeInputItem(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return {
      displayName: cleanDisplayName(raw.name !== undefined ? raw.name : raw.displayName),
      email: cleanEmail(raw.email),
      accessPin: raw.accessPin !== undefined ? String(raw.accessPin).trim() : '',
      monthlySalary: raw.monthlySalary !== undefined ? raw.monthlySalary : raw.salary
    };
  }
  const str = String(raw ?? '').trim();
  if (!str) {
    return { displayName: '', email: '', accessPin: '', monthlySalary: 0 };
  }
  const angleMatch = str.match(/^(.*?)<\s*([^<>\s]+)\s*>$/);
  if (angleMatch) {
    return {
      displayName: cleanDisplayName(angleMatch[1]),
      email: cleanEmail(angleMatch[2]),
      accessPin: '',
      monthlySalary: 0
    };
  }
  return {
    displayName: cleanDisplayName(str),
    email: '',
    accessPin: '',
    monthlySalary: 0
  };
}

/**
 * Create an employee allowlist store backed by the MySQL `allowed_employees` table.
 */
function createEmployeeStore(db) {
  async function init() {
    await ensureSchema(db);
  }

  async function listEmployees() {
    const [rows] = await db.query(
      'SELECT name_key, display_name, email, report_token, access_pin, monthly_salary FROM allowed_employees ORDER BY display_name ASC'
    );
    const result = [];
    for (const row of rows || []) {
      const nameKey = String(row.name_key);
      let reportToken = String(row.report_token || '');
      const accessPin = String(row.access_pin || '');
      const monthlySalary = Number(row.monthly_salary || 0);
      if (!reportToken) {
        reportToken = generateReportToken();
        await db.query(
          'UPDATE allowed_employees SET report_token = ? WHERE name_key = ?',
          [reportToken, nameKey]
        );
      }
      result.push({
        nameKey,
        displayName: String(row.display_name),
        email: String(row.email || ''),
        reportToken,
        accessPin,
        monthlySalary
      });
    }
    return result;
  }

  async function addEmployees(namesInput, singleEmail) {
    let rawList;
    if (Array.isArray(namesInput)) {
      rawList = namesInput;
    } else if (
      typeof namesInput === 'string' &&
      singleEmail !== undefined &&
      String(singleEmail).trim() !== '' &&
      !/[\r\n,]/.test(namesInput)
    ) {
      rawList = [{ name: namesInput, email: singleEmail }];
    } else {
      rawList = String(namesInput ?? '').split(/[\r\n,]+/);
    }

    const uniqueByKey = new Map();
    const invalidNames = [];
    const invalidEmails = [];

    for (const raw of rawList) {
      const parsed = parseEmployeeInputItem(raw);
      if (!parsed.displayName) continue;
      if (!isValidEmployeeName(parsed.displayName)) {
        invalidNames.push(parsed.displayName);
        continue;
      }
      if (!isValidEmail(parsed.email)) {
        invalidEmails.push(parsed.email);
        continue;
      }
      if (parsed.accessPin && !isValidPin(parsed.accessPin)) {
        const err = new Error('Employee PIN must be exactly 4 digits');
        err.statusCode = 400;
        throw err;
      }
      const key = normalizeEmployeeKey(parsed.displayName);
      if (key) {
        const existing = uniqueByKey.get(key);
        const salaryVal = parseMonthlySalary(parsed.monthlySalary);
        uniqueByKey.set(key, {
          name_key: key,
          display_name: parsed.displayName,
          email: parsed.email || (existing ? existing.email : ''),
          report_token: (existing && existing.report_token) || generateReportToken(),
          access_pin: parsed.accessPin || (existing && existing.access_pin) || '',
          monthly_salary: salaryVal > 0 ? salaryVal : (existing ? existing.monthly_salary : 0)
        });
      }
    }

    if (invalidNames.length > 0) {
      const err = new Error(
        `Invalid employee name(s): ${invalidNames.join(', ')}. Use 2 to 60 letters, spaces, dot, apostrophe, or hyphen.`
      );
      err.statusCode = 400;
      throw err;
    }
    if (invalidEmails.length > 0) {
      const err = new Error(`Invalid employee email(s): ${invalidEmails.join(', ')}`);
      err.statusCode = 400;
      throw err;
    }

    const rows = Array.from(uniqueByKey.values());
    if (rows.length === 0) {
      const err = new Error('Please enter at least one valid employee name');
      err.statusCode = 400;
      throw err;
    }

    const placeholders = rows.map(() => '(?, ?, ?, ?, ?, ?)').join(', ');
    const params = rows.flatMap((r) => [
      r.name_key,
      r.display_name,
      r.email,
      r.report_token,
      r.access_pin,
      r.monthly_salary
    ]);
    await db.query(
      `INSERT INTO allowed_employees (name_key, display_name, email, report_token, access_pin, monthly_salary)
       VALUES ${placeholders}
       ON DUPLICATE KEY UPDATE
         display_name = VALUES(display_name),
         email = IF(VALUES(email) <> '', VALUES(email), email),
         report_token = IF(report_token = '', VALUES(report_token), report_token),
         access_pin = IF(access_pin = '', VALUES(access_pin), access_pin),
         monthly_salary = IF(VALUES(monthly_salary) > 0, VALUES(monthly_salary), monthly_salary)`,
      params
    );

    const all = await listEmployees();
    const byKey = new Map(all.map((emp) => [emp.nameKey, emp]));
    return rows.map((row) => byKey.get(row.name_key) || {
      nameKey: row.name_key,
      displayName: row.display_name,
      email: row.email,
      reportToken: row.report_token,
      accessPin: row.access_pin,
      monthlySalary: row.monthly_salary
    });
  }

  async function updateEmployee(nameKey, { displayName, email, accessPin, monthlySalary } = {}) {
    const key = normalizeEmployeeKey(nameKey);
    if (!key) {
      const err = new Error('Valid employee key is required');
      err.statusCode = 400;
      throw err;
    }

    const list = await listEmployees();
    const existing = list.find((emp) => emp.nameKey === key);
    if (!existing) {
      const err = new Error('Employee not found');
      err.statusCode = 404;
      throw err;
    }

    const nextDisplayName =
      displayName !== undefined ? cleanDisplayName(displayName) : existing.displayName;
    if (!isValidEmployeeName(nextDisplayName)) {
      const err = new Error(
        'Name must be 2 to 60 characters and contain only letters, spaces, dot, apostrophe, or hyphen'
      );
      err.statusCode = 400;
      throw err;
    }

    const nextEmail = email !== undefined ? cleanEmail(email) : existing.email;
    if (!isValidEmail(nextEmail)) {
      const err = new Error(`Invalid employee email: ${nextEmail}`);
      err.statusCode = 400;
      throw err;
    }

    const nextPin = accessPin !== undefined ? String(accessPin).trim() : existing.accessPin;
    if (nextPin !== '' && !isValidPin(nextPin)) {
      const err = new Error('Employee PIN must be exactly 4 digits (or empty to use shared PIN)');
      err.statusCode = 400;
      throw err;
    }

    const nextSalary =
      monthlySalary !== undefined ? parseMonthlySalary(monthlySalary) : existing.monthlySalary;

    await db.query(
      'UPDATE allowed_employees SET display_name = ?, email = ?, access_pin = ?, monthly_salary = ? WHERE name_key = ?',
      [nextDisplayName, nextEmail, nextPin, nextSalary, key]
    );
    return {
      nameKey: key,
      displayName: nextDisplayName,
      email: nextEmail,
      reportToken: existing.reportToken,
      accessPin: nextPin,
      monthlySalary: nextSalary
    };
  }

  async function resetReportToken(nameKey) {
    const key = normalizeEmployeeKey(nameKey);
    if (!key) {
      const err = new Error('Valid employee key is required');
      err.statusCode = 400;
      throw err;
    }
    const nextToken = generateReportToken();
    const [result] = await db.query(
      'UPDATE allowed_employees SET report_token = ? WHERE name_key = ?',
      [nextToken, key]
    );
    if (!result || result.affectedRows === 0) {
      const err = new Error('Employee not found');
      err.statusCode = 404;
      throw err;
    }
    return { nameKey: key, reportToken: nextToken };
  }

  async function verifyReportAccess(nameKey, candidateToken) {
    const key = normalizeEmployeeKey(nameKey);
    const token = typeof candidateToken === 'string' ? candidateToken.trim() : '';
    if (!key || !token) {
      return null;
    }
    const list = await listEmployees();
    const match = list.find((emp) => emp.nameKey === key);
    if (!match || !match.reportToken) {
      return null;
    }
    if (!constantTimeEqual(token, match.reportToken)) {
      return null;
    }
    return match;
  }

  async function verifyPinForReport(nameOrKey, candidatePin, sharedPin = '') {
    const key = normalizeEmployeeKey(nameOrKey);
    const pin = String(candidatePin ?? '').trim();
    if (!key) {
      return { status: 'invalid', employee: null };
    }
    const list = await listEmployees();
    const match = list.find((emp) => emp.nameKey === key);
    if (!match) {
      return { status: 'invalid', employee: null };
    }
    const expectedPin = match.accessPin || String(sharedPin || '').trim();
    if (!isValidPin(expectedPin)) {
      return { status: 'not_configured', employee: null };
    }
    if (!isValidPin(pin) || !constantTimeEqual(pin, expectedPin)) {
      return { status: 'invalid', employee: null };
    }
    return { status: 'ok', employee: match };
  }

  async function removeEmployee(nameKey) {
    const key = normalizeEmployeeKey(nameKey);
    if (!key) {
      const err = new Error('Valid employee key is required');
      err.statusCode = 400;
      throw err;
    }

    const [result] = await db.query(
      'DELETE FROM allowed_employees WHERE name_key = ?',
      [key]
    );
    if (!result || result.affectedRows === 0) {
      const err = new Error('Employee not found');
      err.statusCode = 404;
      throw err;
    }
    return { removed: true, nameKey: key };
  }

  /**
   * Resolve a submitted employee name against the admin allowlist.
   * Matches ignoring case sensitivity and all spaces.
   * If no names are configured yet, all valid names are allowed.
   */
  async function resolveSubmittedName(submittedName) {
    const cleaned = cleanDisplayName(submittedName);
    const list = await listEmployees();
    if (list.length === 0) {
      return { allowed: true, canonicalName: cleaned, restricted: false };
    }
    const key = normalizeEmployeeKey(cleaned);
    const match = list.find((emp) => emp.nameKey === key);
    if (!match) {
      return { allowed: false, canonicalName: null, restricted: true };
    }
    return { allowed: true, canonicalName: match.displayName, restricted: true };
  }

  async function getCarryForwardMap(monthStr) {
    const [rows] = await db.query(
      'SELECT name_key, carry_minutes FROM employee_carryforward WHERE month_str = ?',
      [monthStr]
    );
    const map = {};
    for (const row of rows || []) {
      map[String(row.name_key)] = Number(row.carry_minutes || 0);
    }
    return map;
  }

  async function saveCarryForwardForMonth(monthStr, entries) {
    const list = (entries || []).filter((e) => e && e.nameKey);
    if (!monthStr || list.length === 0) {
      return;
    }
    const placeholders = list.map(() => '(?, ?, ?)').join(', ');
    const params = list.flatMap((e) => [
      monthStr,
      e.nameKey,
      Math.max(0, Math.round(Number(e.carryMinutes || 0)))
    ]);
    await db.query(
      `INSERT INTO employee_carryforward (month_str, name_key, carry_minutes)
       VALUES ${placeholders}
       ON DUPLICATE KEY UPDATE carry_minutes = VALUES(carry_minutes)`,
      params
    );
  }

  return {
    init,
    listEmployees,
    addEmployees,
    updateEmployee,
    resetReportToken,
    verifyReportAccess,
    verifyPinForReport,
    removeEmployee,
    resolveSubmittedName,
    getCarryForwardMap,
    saveCarryForwardForMonth
  };
}

module.exports = {
  NAME_PATTERN,
  cleanDisplayName,
  isValidEmployeeName,
  cleanEmail,
  isValidEmail,
  isValidPin,
  parseMonthlySalary,
  parseEmployeeInputItem,
  createEmployeeStore
};
