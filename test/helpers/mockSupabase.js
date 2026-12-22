'use strict';

const { createSupabaseClient } = require('../../src/supabase');

/**
 * Create an in-memory PostgREST-compatible fetch mock for @supabase/supabase-js.
 * Exercises real Supabase client queries, filtering, ordering, deletes, and Postgres 23505 errors.
 */
function createMockSupabase(config) {
  const tables = {
    sessions: [],
    employees: [],
    attendance: []
  };
  let nextAttendanceId = 1;

  function matchesFilters(row, searchParams) {
    for (const [col, expr] of searchParams.entries()) {
      if (col === 'select' || col === 'order' || col === 'limit') {
        continue;
      }
      if (expr.startsWith('eq.')) {
        const expected = expr.slice(3);
        if (String(row[col]) !== expected) return false;
      } else if (expr === 'is.null') {
        if (row[col] !== null && row[col] !== undefined) return false;
      } else if (expr.startsWith('gt.')) {
        const minVal = expr.slice(3);
        if (!(String(row[col]) > minVal)) return false;
      }
    }
    return true;
  }

  function applyOrderAndLimit(rows, searchParams) {
    let result = [...rows];
    const order = searchParams.get('order');
    if (order) {
      const [col, dir] = order.split('.');
      const factor = dir === 'desc' ? -1 : 1;
      result.sort((a, b) => {
        if (a[col] < b[col]) return -1 * factor;
        if (a[col] > b[col]) return 1 * factor;
        return 0;
      });
    }
    const limit = searchParams.get('limit');
    if (limit) {
      result = result.slice(0, Number(limit));
    }
    return result;
  }

  function jsonResponse(body, status = 200, extraHeaders = {}) {
    return new Response(JSON.stringify(body), {
      status,
      headers: {
        'content-type': 'application/json',
        ...extraHeaders
      }
    });
  }

  async function mockFetch(url, init = {}) {
    const parsed = new URL(url);
    const tableName = parsed.pathname.split('/').pop();
    const method = (init.method || 'GET').toUpperCase();
    const headers = new Headers(init.headers || {});
    const accept = headers.get('accept') || '';
    const isSingleObject = accept.includes('application/vnd.pgrst.object+json');

    if (!tables[tableName]) {
      return jsonResponse({ message: `Unknown table ${tableName}` }, 404);
    }

    if (method === 'GET') {
      const filtered = tables[tableName].filter((r) => matchesFilters(r, parsed.searchParams));
      const ordered = applyOrderAndLimit(filtered, parsed.searchParams);
      if (isSingleObject) {
        if (ordered.length === 0) {
          return jsonResponse(
            { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' },
            406
          );
        }
        return jsonResponse(ordered[0], 200);
      }
      return jsonResponse(ordered, 200);
    }

    if (method === 'POST') {
      const body = JSON.parse(init.body || '{}');
      const items = Array.isArray(body) ? body : [body];
      const inserted = [];

      for (const item of items) {
        if (tableName === 'attendance') {
          if (item.employee_id) {
            const dup = tables.attendance.some(
              (r) =>
                r.attendance_date === item.attendance_date &&
                r.employee_id === item.employee_id &&
                r.punch_type === item.punch_type
            );
            if (dup) {
              return jsonResponse(
                {
                  code: '23505',
                  message:
                    'duplicate key value violates unique constraint "idx_attendance_unique_employee_punch_per_day"'
                },
                409
              );
            }
          }
          const row = {
            id: nextAttendanceId++,
            created_at: new Date().toISOString(),
            ...item
          };
          tables.attendance.push(row);
          inserted.push(row);
        } else if (tableName === 'employees') {
          if (item.credential_id) {
            const dupCred = tables.employees.some(
              (e) => e.credential_id === item.credential_id
            );
            if (dupCred) {
              return jsonResponse({ code: '23505', message: 'duplicate credential_id' }, 409);
            }
          }
          const row = { ...item };
          tables.employees.push(row);
          inserted.push(row);
        } else {
          const row = { ...item };
          tables[tableName].push(row);
          inserted.push(row);
        }
      }

      if (isSingleObject) {
        return jsonResponse(inserted[0], 201);
      }
      return jsonResponse(inserted, 201);
    }

    if (method === 'PATCH') {
      const patch = JSON.parse(init.body || '{}');
      const updated = [];
      for (const row of tables[tableName]) {
        if (matchesFilters(row, parsed.searchParams)) {
          if (tableName === 'employees' && patch.credential_id) {
            const dupCred = tables.employees.some(
              (e) => e.id !== row.id && e.credential_id === patch.credential_id
            );
            if (dupCred) {
              return jsonResponse({ code: '23505', message: 'duplicate credential_id' }, 409);
            }
          }
          Object.assign(row, patch);
          updated.push({ ...row });
        }
      }
      if (isSingleObject) {
        if (updated.length === 0) {
          return jsonResponse({ code: 'PGRST116', message: 'No rows updated' }, 406);
        }
        return jsonResponse(updated[0], 200);
      }
      return jsonResponse(updated, 200);
    }

    if (method === 'DELETE') {
      const deleted = [];
      const kept = [];
      for (const row of tables[tableName]) {
        if (matchesFilters(row, parsed.searchParams)) {
          deleted.push(row);
        } else {
          kept.push(row);
        }
      }
      tables[tableName] = kept;
      if (isSingleObject) {
        if (deleted.length === 0) {
          return jsonResponse({ code: 'PGRST116', message: 'No rows deleted' }, 406);
        }
        return jsonResponse(deleted[0], 200);
      }
      return jsonResponse(deleted, 200);
    }

    return jsonResponse({ message: `Unsupported method ${method}` }, 405);
  }

  const supabase = createSupabaseClient(config, {
    global: { fetch: mockFetch }
  });

  return { supabase, tables };
}

module.exports = {
  createMockSupabase
};
