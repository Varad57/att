'use strict';

/**
 * Create an in-memory MySQL 8-compatible db pool mock.
 * Exercises parameterized SQL queries, InnoDB-style serialized transactions,
 * and ER_DUP_ENTRY unique constraint errors.
 */
function createMockMysql() {
  const tables = {
    sessions: [],
    attendance: [],
    holidays: [],
    allowed_employees: [],
    employee_carryforward: [],
    company_settings: [],
    audit_logs: [],
    employee_queries: []
  };
  let nextAttendanceId = 1;
  let nextAuditId = 1;
  let nextQueryId = 1;
  let schemaExecuted = 0;
  let txQueue = Promise.resolve();

  function cloneRow(row) {
    return { ...row };
  }

  function makeDupError(constraintName) {
    const err = new Error(`Duplicate entry for key '${constraintName}'`);
    err.code = 'ER_DUP_ENTRY';
    err.errno = 1062;
    return err;
  }

  function normalizeSql(sql) {
    return String(sql).replace(/\s+/g, ' ').trim();
  }

  async function query(sql, params = []) {
    const text = normalizeSql(sql);

    if (/^CREATE TABLE IF NOT EXISTS /i.test(text)) {
      schemaExecuted += 1;
      return [{ warningStatus: 0 }, []];
    }

    if (
      text.startsWith(
        "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'allowed_employees'"
      )
    ) {
      return [
        [
          { COLUMN_NAME: 'name_key' },
          { COLUMN_NAME: 'display_name' },
          { COLUMN_NAME: 'email' },
          { COLUMN_NAME: 'report_token' },
          { COLUMN_NAME: 'access_pin' },
          { COLUMN_NAME: 'monthly_salary' },
          { COLUMN_NAME: 'created_at' }
        ],
        []
      ];
    }

    if (
      text.startsWith(
        "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'company_settings'"
      )
    ) {
      return [
        [
          { COLUMN_NAME: 'id' },
          { COLUMN_NAME: 'company_name' },
          { COLUMN_NAME: 'employee_report_pin' }
        ],
        []
      ];
    }

    if (/^ALTER TABLE /i.test(text)) {
      return [{ warningStatus: 0 }, []];
    }

    if (/^SELECT 1$/i.test(text)) {
      return [[{ 1: 1 }], []];
    }

    // --- SESSIONS ---
    if (
      text.startsWith(
        'SELECT * FROM sessions WHERE ended_early_at IS NULL AND ends_at > ? ORDER BY started_at DESC LIMIT 1'
      )
    ) {
      const [nowSql] = params;
      const matched = tables.sessions
        .filter((s) => !s.ended_early_at && String(s.ends_at) > String(nowSql))
        .sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)))
        .slice(0, 1)
        .map(cloneRow);
      return [matched, []];
    }

    if (text.startsWith('SELECT * FROM sessions WHERE id = ? LIMIT 1')) {
      const [id] = params;
      const found = tables.sessions.find((s) => s.id === id);
      return [found ? [cloneRow(found)] : [], []];
    }

    if (text.startsWith('SELECT * FROM sessions ORDER BY started_at DESC LIMIT 1')) {
      const sorted = [...tables.sessions]
        .sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)))
        .slice(0, 1)
        .map(cloneRow);
      return [sorted, []];
    }

    if (text.startsWith('INSERT INTO sessions (')) {
      const [id, secret, started_at, ends_at, minutes, lat, lng, radius] = params;
      if (tables.sessions.some((s) => s.id === id)) {
        throw makeDupError('PRIMARY');
      }
      tables.sessions.push({
        id,
        secret,
        started_at,
        ends_at,
        minutes,
        lat,
        lng,
        radius,
        ended_early_at: null
      });
      return [{ affectedRows: 1 }, []];
    }

    if (text.startsWith('UPDATE sessions SET ends_at = ?, minutes = ? WHERE id = ?')) {
      const [ends_at, minutes, id] = params;
      let affectedRows = 0;
      for (const s of tables.sessions) {
        if (s.id === id) {
          s.ends_at = ends_at;
          s.minutes = minutes;
          affectedRows += 1;
        }
      }
      return [{ affectedRows }, []];
    }

    if (
      text.startsWith(
        'UPDATE sessions SET lat = ?, lng = ?, radius = ?, ends_at = ?, minutes = ? WHERE ended_early_at IS NULL'
      )
    ) {
      const [lat, lng, radius, ends_at, minutes] = params;
      let affectedRows = 0;
      for (const s of tables.sessions) {
        if (!s.ended_early_at) {
          s.lat = lat;
          s.lng = lng;
          s.radius = radius;
          s.ends_at = ends_at;
          s.minutes = minutes;
          affectedRows += 1;
        }
      }
      return [{ affectedRows }, []];
    }

    if (text.startsWith('UPDATE sessions SET ended_early_at = ? WHERE id = ?')) {
      const [ended_early_at, id] = params;
      let affectedRows = 0;
      for (const s of tables.sessions) {
        if (s.id === id) {
          s.ended_early_at = ended_early_at;
          affectedRows += 1;
        }
      }
      return [{ affectedRows }, []];
    }

    // --- ATTENDANCE ---
    if (
      text.startsWith(
        'SELECT id, device_id, punch_type, name, name_key FROM attendance WHERE attendance_date = ?'
      )
    ) {
      const [date] = params;
      const rows = tables.attendance
        .filter((r) => r.attendance_date === date)
        .map((r) => ({
          id: r.id,
          device_id: r.device_id,
          punch_type: r.punch_type,
          name: r.name,
          name_key: r.name_key
        }));
      return [rows, []];
    }

    if (text.startsWith('INSERT INTO attendance (')) {
      const [
        attendance_date,
        attendance_time,
        punch_type,
        name,
        name_key,
        latitude,
        longitude,
        distance_m,
        accuracy_m,
        device_id,
        session_id
      ] = params;

      if (
        tables.attendance.some(
          (r) =>
            r.attendance_date === attendance_date &&
            r.device_id === device_id &&
            r.punch_type === punch_type
        )
      ) {
        throw makeDupError('uniq_attendance_device_punch_day');
      }

      if (
        tables.attendance.some(
          (r) =>
            r.attendance_date === attendance_date &&
            r.name_key === name_key &&
            r.punch_type === punch_type
        )
      ) {
        throw makeDupError('uniq_attendance_name_punch_day');
      }

      const id = nextAttendanceId++;
      tables.attendance.push({
        id,
        attendance_date,
        attendance_time,
        punch_type,
        name,
        name_key,
        latitude,
        longitude,
        distance_m,
        accuracy_m,
        device_id,
        session_id,
        created_at: new Date().toISOString()
      });
      return [{ insertId: id, affectedRows: 1 }, []];
    }

    if (text.startsWith('SELECT * FROM attendance WHERE id = ? LIMIT 1')) {
      const [id] = params;
      const found = tables.attendance.find((r) => r.id === id);
      return [found ? [cloneRow(found)] : [], []];
    }

    if (
      text.startsWith('SELECT punch_type FROM attendance WHERE attendance_date = ? AND device_id = ?')
    ) {
      const [date, deviceId] = params;
      const rows = tables.attendance
        .filter((r) => r.attendance_date === date && r.device_id === deviceId)
        .map((r) => ({ punch_type: r.punch_type }));
      return [rows, []];
    }

    if (text.startsWith('SELECT * FROM attendance')) {
      let rows = [...tables.attendance];
      let idx = 0;
      if (text.includes('attendance_date = ?')) {
        const date = params[idx++];
        rows = rows.filter((r) => r.attendance_date === date);
      } else if (text.includes('attendance_date >= ? AND attendance_date <= ?')) {
        const startDate = params[idx++];
        const endDate = params[idx++];
        rows = rows.filter(
          (r) => r.attendance_date >= startDate && r.attendance_date <= endDate
        );
      }
      if (text.includes('punch_type = ?')) {
        const punchType = params[idx++];
        rows = rows.filter((r) => r.punch_type === punchType);
      }
      rows.sort((a, b) => a.id - b.id);
      return [rows.map(cloneRow), []];
    }

    // --- HOLIDAYS ---
    if (
      text.startsWith(
        'SELECT holiday_date, label FROM holidays WHERE holiday_date >= ? AND holiday_date <= ? ORDER BY holiday_date ASC'
      )
    ) {
      const [startDate, endDate] = params;
      const rows = tables.holidays
        .filter((h) => h.holiday_date >= startDate && h.holiday_date <= endDate)
        .sort((a, b) => a.holiday_date.localeCompare(b.holiday_date))
        .map(cloneRow);
      return [rows, []];
    }

    if (text.startsWith('INSERT INTO holidays (holiday_date, label) VALUES')) {
      let affectedRows = 0;
      for (let i = 0; i < params.length; i += 2) {
        const holiday_date = params[i];
        const label = params[i + 1];
        const existing = tables.holidays.find((h) => h.holiday_date === holiday_date);
        if (existing) {
          existing.label = label;
        } else {
          tables.holidays.push({
            holiday_date,
            label,
            created_at: new Date().toISOString()
          });
        }
        affectedRows += 1;
      }
      return [{ affectedRows }, []];
    }

    if (text.startsWith('DELETE FROM holidays WHERE holiday_date = ?')) {
      const [dateStr] = params;
      const before = tables.holidays.length;
      tables.holidays = tables.holidays.filter((h) => h.holiday_date !== dateStr);
      return [{ affectedRows: before - tables.holidays.length }, []];
    }

    // --- ALLOWED EMPLOYEES ---
    if (
      text.startsWith(
        'SELECT name_key, display_name, email, report_token, access_pin, monthly_salary FROM allowed_employees ORDER BY display_name ASC'
      )
    ) {
      const rows = [...tables.allowed_employees]
        .sort((a, b) => a.display_name.localeCompare(b.display_name))
        .map(cloneRow);
      return [rows, []];
    }

    if (
      text.startsWith(
        'INSERT INTO allowed_employees (name_key, display_name, email, report_token, access_pin, monthly_salary) VALUES'
      )
    ) {
      let affectedRows = 0;
      for (let i = 0; i < params.length; i += 6) {
        const name_key = params[i];
        const display_name = params[i + 1];
        const email = params[i + 2];
        const report_token = params[i + 3];
        const access_pin = params[i + 4];
        const monthly_salary = Number(params[i + 5] || 0);
        const existing = tables.allowed_employees.find((e) => e.name_key === name_key);
        if (existing) {
          existing.display_name = display_name;
          if (email) {
            existing.email = email;
          }
          if (!existing.report_token) {
            existing.report_token = report_token;
          }
          if (!existing.access_pin) {
            existing.access_pin = access_pin;
          }
          if (monthly_salary > 0) {
            existing.monthly_salary = monthly_salary;
          }
        } else {
          tables.allowed_employees.push({
            name_key,
            display_name,
            email: email || '',
            report_token: report_token || '',
            access_pin: access_pin || '',
            monthly_salary,
            created_at: new Date().toISOString()
          });
        }
        affectedRows += 1;
      }
      return [{ affectedRows }, []];
    }

    if (
      text.startsWith(
        'UPDATE allowed_employees SET display_name = ?, email = ?, access_pin = ?, monthly_salary = ? WHERE name_key = ?'
      )
    ) {
      const [display_name, email, access_pin, monthly_salary, name_key] = params;
      let affectedRows = 0;
      for (const e of tables.allowed_employees) {
        if (e.name_key === name_key) {
          e.display_name = display_name;
          e.email = email;
          e.access_pin = access_pin;
          e.monthly_salary = Number(monthly_salary || 0);
          affectedRows += 1;
        }
      }
      return [{ affectedRows }, []];
    }

    // --- EMPLOYEE CARRYFORWARD ---
    if (
      text.startsWith(
        'SELECT name_key, carry_minutes FROM employee_carryforward WHERE month_str = ?'
      )
    ) {
      const [month_str] = params;
      const rows = tables.employee_carryforward
        .filter((r) => r.month_str === month_str)
        .map(cloneRow);
      return [rows, []];
    }

    if (
      text.startsWith(
        'INSERT INTO employee_carryforward (month_str, name_key, carry_minutes) VALUES'
      )
    ) {
      let affectedRows = 0;
      for (let i = 0; i < params.length; i += 3) {
        const month_str = params[i];
        const name_key = params[i + 1];
        const carry_minutes = Number(params[i + 2] || 0);
        const existing = tables.employee_carryforward.find(
          (r) => r.month_str === month_str && r.name_key === name_key
        );
        if (existing) {
          existing.carry_minutes = carry_minutes;
        } else {
          tables.employee_carryforward.push({ month_str, name_key, carry_minutes });
        }
        affectedRows += 1;
      }
      return [{ affectedRows }, []];
    }

    if (
      text.startsWith(
        'UPDATE allowed_employees SET report_token = ?, access_pin = ? WHERE name_key = ?'
      )
    ) {
      const [report_token, access_pin, name_key] = params;
      let affectedRows = 0;
      for (const e of tables.allowed_employees) {
        if (e.name_key === name_key) {
          e.report_token = report_token;
          e.access_pin = access_pin;
          affectedRows += 1;
        }
      }
      return [{ affectedRows }, []];
    }

    if (text.startsWith('UPDATE allowed_employees SET report_token = ? WHERE name_key = ?')) {
      const [report_token, name_key] = params;
      let affectedRows = 0;
      for (const e of tables.allowed_employees) {
        if (e.name_key === name_key) {
          e.report_token = report_token;
          affectedRows += 1;
        }
      }
      return [{ affectedRows }, []];
    }

    if (text.startsWith('DELETE FROM allowed_employees WHERE name_key = ?')) {
      const [nameKey] = params;
      const before = tables.allowed_employees.length;
      tables.allowed_employees = tables.allowed_employees.filter((e) => e.name_key !== nameKey);
      return [{ affectedRows: before - tables.allowed_employees.length }, []];
    }

    // --- COMPANY SETTINGS ---
    if (text.startsWith('SELECT * FROM company_settings WHERE id = 1 LIMIT 1')) {
      const found = tables.company_settings.find((r) => r.id === 1);
      return [found ? [cloneRow(found)] : [], []];
    }

    if (text.startsWith('INSERT INTO company_settings (')) {
      const [
        company_name,
        expected_in_time,
        lunch_min_window_min,
        standard_shift_min,
        full_day_min_min,
        half_day_min_min,
        half_day_max_min,
        admin_password_hash
      ] = params;
      if (!tables.company_settings.some((r) => r.id === 1)) {
        tables.company_settings.push({
          id: 1,
          company_name,
          logo_url: '',
          expected_in_time,
          lunch_min_window_min,
          standard_shift_min,
          full_day_min_min,
          half_day_min_min,
          half_day_max_min,
          employee_report_pin: '',
          admin_password_hash,
          updated_at: new Date().toISOString()
        });
      }
      return [{ affectedRows: 1 }, []];
    }

    if (text.startsWith('UPDATE company_settings SET admin_password_hash = ? WHERE id = 1')) {
      const [admin_password_hash] = params;
      for (const row of tables.company_settings) {
        if (row.id === 1) {
          row.admin_password_hash = admin_password_hash;
          row.updated_at = new Date().toISOString();
        }
      }
      return [{ affectedRows: 1 }, []];
    }

    if (text.startsWith('UPDATE company_settings SET company_name = ?')) {
      const [
        company_name,
        logo_url,
        expected_in_time,
        lunch_min_window_min,
        standard_shift_min,
        full_day_min_min,
        half_day_min_min,
        half_day_max_min,
        employee_report_pin
      ] = params;
      for (const row of tables.company_settings) {
        if (row.id === 1) {
          row.company_name = company_name;
          row.logo_url = logo_url;
          row.expected_in_time = expected_in_time;
          row.lunch_min_window_min = lunch_min_window_min;
          row.standard_shift_min = standard_shift_min;
          row.full_day_min_min = full_day_min_min;
          row.half_day_min_min = half_day_min_min;
          row.half_day_max_min = half_day_max_min;
          row.employee_report_pin = employee_report_pin;
          row.updated_at = new Date().toISOString();
        }
      }
      return [{ affectedRows: 1 }, []];
    }

    // --- AUDIT LOGS ---
    if (text.startsWith('INSERT INTO audit_logs (action, details, actor, ip_address) VALUES (?, ?, ?, ?)')) {
      const [action, details, actor, ip_address] = params;
      const id = nextAuditId++;
      tables.audit_logs.push({
        id,
        action,
        details,
        actor,
        ip_address,
        created_at: new Date().toISOString()
      });
      return [{ insertId: id, affectedRows: 1 }, []];
    }

    if (
      text.startsWith(
        'SELECT id, action, details, actor, ip_address, created_at FROM audit_logs ORDER BY id DESC LIMIT ?'
      )
    ) {
      const [limit] = params;
      const rows = [...tables.audit_logs]
        .sort((a, b) => b.id - a.id)
        .slice(0, Number(limit))
        .map(cloneRow);
      return [rows, []];
    }

    // --- EMPLOYEE QUERIES ---
    if (
      text.startsWith(
        'INSERT INTO employee_queries (employee_name, name_key, message, status, session_id, device_id) VALUES (?, ?, ?, ?, ?, ?)'
      )
    ) {
      const [employee_name, name_key, message, status, session_id, device_id] = params;
      const id = nextQueryId++;
      tables.employee_queries.push({
        id,
        employee_name,
        name_key,
        message,
        status: status || 'pending',
        session_id: session_id || '',
        device_id: device_id || '',
        created_at: new Date().toISOString()
      });
      return [{ insertId: id, affectedRows: 1 }, []];
    }

    if (
      text.startsWith(
        'SELECT id, employee_name, name_key, message, status, session_id, device_id, created_at FROM employee_queries ORDER BY id DESC LIMIT ?'
      )
    ) {
      const [limit] = params;
      const rows = [...tables.employee_queries]
        .sort((a, b) => b.id - a.id)
        .slice(0, Number(limit))
        .map(cloneRow);
      return [rows, []];
    }

    if (text.startsWith("UPDATE employee_queries SET status = 'resolved' WHERE id = ?")) {
      const [id] = params;
      let affectedRows = 0;
      for (const q of tables.employee_queries) {
        if (q.id === Number(id)) {
          q.status = 'resolved';
          affectedRows += 1;
        }
      }
      return [{ affectedRows }, []];
    }

    if (text.startsWith('DELETE FROM employee_queries WHERE id = ?')) {
      const [id] = params;
      const before = tables.employee_queries.length;
      tables.employee_queries = tables.employee_queries.filter((q) => q.id !== Number(id));
      return [{ affectedRows: before - tables.employee_queries.length }, []];
    }

    throw new Error(`Unsupported mock SQL: ${text}`);
  }

  function withTransaction(fn) {
    const run = txQueue.then(() => fn({ query }));
    txQueue = run.catch(() => {});
    return run;
  }

  const db = {
    query,
    withTransaction,
    getSchemaRuns: () => schemaExecuted
  };

  return { db, tables };
}

module.exports = {
  createMockMysql
};
