'use strict';

const { ensureSchema } = require('./db');
const { normalizeEmployeeKey } = require('./excel');

const NAME_PATTERN = /^[\p{L}\p{M} .'-]+$/u;

function cleanDisplayName(name) {
  return String(name ?? '')
    .trim()
    .replace(/\s+/g, ' ');
}

function isValidEmployeeName(name) {
  const cleaned = cleanDisplayName(name);
  return cleaned.length >= 2 && cleaned.length <= 60 && NAME_PATTERN.test(cleaned);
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
      'SELECT name_key, display_name FROM allowed_employees ORDER BY display_name ASC'
    );
    return (rows || []).map((row) => ({
      nameKey: String(row.name_key),
      displayName: String(row.display_name)
    }));
  }

  async function addEmployees(namesInput) {
    const rawList = Array.isArray(namesInput)
      ? namesInput
      : String(namesInput ?? '').split(/[\r\n,]+/);

    const uniqueByKey = new Map();
    const invalid = [];

    for (const raw of rawList) {
      const cleaned = cleanDisplayName(raw);
      if (!cleaned) continue;
      if (!isValidEmployeeName(cleaned)) {
        invalid.push(cleaned);
        continue;
      }
      const key = normalizeEmployeeKey(cleaned);
      if (key) {
        uniqueByKey.set(key, { name_key: key, display_name: cleaned });
      }
    }

    if (invalid.length > 0) {
      const err = new Error(
        `Invalid employee name(s): ${invalid.join(', ')}. Use 2 to 60 letters, spaces, dot, apostrophe, or hyphen.`
      );
      err.statusCode = 400;
      throw err;
    }

    const rows = Array.from(uniqueByKey.values());
    if (rows.length === 0) {
      const err = new Error('Please enter at least one valid employee name');
      err.statusCode = 400;
      throw err;
    }

    const placeholders = rows.map(() => '(?, ?)').join(', ');
    const params = rows.flatMap((r) => [r.name_key, r.display_name]);
    await db.query(
      `INSERT INTO allowed_employees (name_key, display_name) VALUES ${placeholders} ON DUPLICATE KEY UPDATE display_name = VALUES(display_name)`,
      params
    );

    return rows.map((row) => ({
      nameKey: row.name_key,
      displayName: row.display_name
    }));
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

  return {
    init,
    listEmployees,
    addEmployees,
    removeEmployee,
    resolveSubmittedName
  };
}

module.exports = {
  NAME_PATTERN,
  cleanDisplayName,
  isValidEmployeeName,
  createEmployeeStore
};
