'use strict';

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

const ALLOWED_EMPLOYEES_TABLE = 'allowed_employees';

function isMissingEmployeesTableError(error) {
  if (!error) return false;
  const code = String(error.code || '');
  const msg = String(error.message || '');
  return (
    code === 'PGRST205' ||
    code === '42P01' ||
    (/allowed_employees/i.test(msg) &&
      /(schema cache|does not exist|could not find the table)/i.test(msg))
  );
}

function createMissingTableError(error) {
  const details = error && error.message ? ` (${error.code || 'ERR'}: ${error.message})` : '';
  const err = new Error(
    `Database table "public.allowed_employees" does not exist yet${details}. Run the SQL in supabase/schema.sql inside your Supabase SQL Editor, then try again.`
  );
  err.statusCode = 503;
  return err;
}

/**
 * Create an employee allowlist store backed by the Supabase `allowed_employees` table.
 */
function createEmployeeStore(supabase) {
  async function init() {
    // Schema is managed via supabase/schema.sql
  }

  async function listEmployees({ throwIfMissing = false } = {}) {
    const { data, error } = await supabase
      .from(ALLOWED_EMPLOYEES_TABLE)
      .select('name_key, display_name, created_at')
      .order('display_name', { ascending: true });

    if (error) {
      if (isMissingEmployeesTableError(error)) {
        if (throwIfMissing) {
          throw createMissingTableError(error);
        }
        return [];
      }
      throw new Error(`Failed to fetch allowed employees: ${error.message}`);
    }
    return (data || []).map((row) => ({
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

    const { data, error } = await supabase
      .from(ALLOWED_EMPLOYEES_TABLE)
      .upsert(rows, { onConflict: 'name_key' })
      .select('name_key, display_name');

    if (error) {
      if (isMissingEmployeesTableError(error)) {
        throw createMissingTableError(error);
      }
      throw new Error(`Failed to save employee names: ${error.message}`);
    }

    return (data || []).map((row) => ({
      nameKey: String(row.name_key),
      displayName: String(row.display_name)
    }));
  }

  async function removeEmployee(nameKey) {
    const key = normalizeEmployeeKey(nameKey);
    if (!key) {
      const err = new Error('Valid employee key is required');
      err.statusCode = 400;
      throw err;
    }

    const { data, error } = await supabase
      .from(ALLOWED_EMPLOYEES_TABLE)
      .delete()
      .eq('name_key', key)
      .select('name_key, display_name');

    if (error) {
      if (isMissingEmployeesTableError(error)) {
        throw createMissingTableError(error);
      }
      throw new Error(`Failed to remove employee: ${error.message}`);
    }
    if (!data || data.length === 0) {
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
