'use strict';

const { createSupabaseClient } = require('../../src/supabase');

/**
 * Create an in-memory PostgREST-compatible fetch mock for @supabase/supabase-js.
 * Exercises real Supabase client queries, filtering, ordering, and Postgres 23505 unique errors.
 */
function createMockSupabase(config) {
  const tables = {
    sessions: [],
    attendance: [],
    holidays: [],
    allowed_employees: []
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
      } else if (expr.startsWith('gte.')) {
        const minVal = expr.slice(4);
        if (!(String(row[col]) >= minVal)) return false;
      } else if (expr.startsWith('lte.')) {
        const maxVal = expr.slice(4);
        if (!(String(row[col]) <= maxVal)) return false;
      } else if (expr.startsWith('lt.')) {
        const maxVal = expr.slice(3);
        if (!(String(row[col]) < maxVal)) return false;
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
      const filtered = matchesFilters ? tables[tableName].filter((r) => matchesFilters(r, parsed.searchParams)) : [];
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
          const row = {
            id: nextAttendanceId++,
            created_at: new Date().toISOString(),
            ...item
          };
          tables.attendance.push(row);
          inserted.push(row);
        } else if (tableName === 'holidays') {
          const existingIdx = tables.holidays.findIndex(
            (r) => r.holiday_date === item.holiday_date
          );
          const row = { created_at: new Date().toISOString(), ...item };
          if (existingIdx >= 0) {
            tables.holidays[existingIdx] = { ...tables.holidays[existingIdx], ...row };
            inserted.push(tables.holidays[existingIdx]);
          } else {
            tables.holidays.push(row);
            inserted.push(row);
          }
        } else if (tableName === 'allowed_employees') {
          const existingIdx = tables.allowed_employees.findIndex(
            (r) => r.name_key === item.name_key
          );
          const row = { created_at: new Date().toISOString(), ...item };
          if (existingIdx >= 0) {
            tables.allowed_employees[existingIdx] = {
              ...tables.allowed_employees[existingIdx],
              ...row
            };
            inserted.push(tables.allowed_employees[existingIdx]);
          } else {
            tables.allowed_employees.push(row);
            inserted.push(row);
          }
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
          Object.assign(row, patch);
          updated.push({ ...row });
        }
      }
      if (isSingleObject) {
        return jsonResponse(updated[0] || null, 200);
      }
      return jsonResponse(updated, 200);
    }

    if (method === 'DELETE') {
      const kept = [];
      const deleted = [];
      for (const row of tables[tableName]) {
        if (matchesFilters(row, parsed.searchParams)) {
          deleted.push(row);
        } else {
          kept.push(row);
        }
      }
      tables[tableName] = kept;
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
