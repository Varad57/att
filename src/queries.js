'use strict';

const { ensureSchema, fromMysqlDateTime } = require('./db');

/**
 * Create an employee query store backed by the MySQL `employee_queries` table.
 */
function createQueryStore(db) {
  async function init() {
    await ensureSchema(db);
  }

  async function createQuery({ employeeName, nameKey, message, sessionId, deviceId = '' }) {
    const cleanName = String(employeeName || '').trim().slice(0, 100);
    const cleanKey = String(nameKey || '').trim().slice(0, 100);
    const cleanMsg = String(message || '')
      .replace(/\r\n/g, '\n')
      .trim()
      .replace(/\s+/g, ' ');

    if (cleanMsg.length < 3 || cleanMsg.length > 300) {
      const err = new Error('Query description must be 3 to 300 characters.');
      err.statusCode = 400;
      throw err;
    }

    const [result] = await db.query(
      'INSERT INTO employee_queries (employee_name, name_key, message, status, session_id, device_id) VALUES (?, ?, ?, ?, ?, ?)',
      [cleanName, cleanKey, cleanMsg, 'pending', String(sessionId || ''), String(deviceId || '').slice(0, 120)]
    );

    return {
      id: Number(result.insertId),
      employeeName: cleanName,
      nameKey: cleanKey,
      message: cleanMsg,
      status: 'pending',
      createdAt: Date.now()
    };
  }

  async function listQueries(limit = 50) {
    const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
    const [rows] = await db.query(
      'SELECT id, employee_name, name_key, message, status, session_id, device_id, created_at FROM employee_queries ORDER BY id DESC LIMIT ?',
      [safeLimit]
    );
    return (rows || []).map((row) => ({
      id: Number(row.id),
      employeeName: String(row.employee_name),
      nameKey: String(row.name_key),
      message: String(row.message),
      status: String(row.status || 'pending'),
      sessionId: String(row.session_id || ''),
      deviceId: String(row.device_id || ''),
      createdAt: fromMysqlDateTime(row.created_at)
    }));
  }

  async function resolveQuery(id) {
    const numId = Number(id);
    if (!Number.isInteger(numId) || numId <= 0) {
      const err = new Error('Valid query ID is required');
      err.statusCode = 400;
      throw err;
    }
    const [result] = await db.query(
      "UPDATE employee_queries SET status = 'resolved' WHERE id = ?",
      [numId]
    );
    if (!result || result.affectedRows === 0) {
      const err = new Error('Query not found');
      err.statusCode = 404;
      throw err;
    }
    return { id: numId, status: 'resolved' };
  }

  async function removeQuery(id) {
    const numId = Number(id);
    if (!Number.isInteger(numId) || numId <= 0) {
      const err = new Error('Valid query ID is required');
      err.statusCode = 400;
      throw err;
    }
    const [result] = await db.query(
      'DELETE FROM employee_queries WHERE id = ?',
      [numId]
    );
    if (!result || result.affectedRows === 0) {
      const err = new Error('Query not found');
      err.statusCode = 404;
      throw err;
    }
    return { removed: true, id: numId };
  }

  return {
    init,
    createQuery,
    listQueries,
    resolveQuery,
    removeQuery
  };
}

module.exports = {
  createQueryStore
};
