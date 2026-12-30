'use strict';

const { ensureSchema, fromMysqlDateTime } = require('./db');

/**
 * Create an audit log store backed by the MySQL `audit_logs` table.
 */
function createAuditStore(db) {
  async function init() {
    await ensureSchema(db);
  }

  async function log({ action, details, actor = 'admin', ip = '' }) {
    const cleanAction = String(action || 'unknown').slice(0, 64);
    const cleanDetails = String(details || '').slice(0, 500);
    const cleanActor = String(actor || 'admin').slice(0, 64);
    const cleanIp = String(ip || '').slice(0, 64);

    await db.query(
      'INSERT INTO audit_logs (action, details, actor, ip_address) VALUES (?, ?, ?, ?)',
      [cleanAction, cleanDetails, cleanActor, cleanIp]
    );
  }

  async function listRecent(limit = 50) {
    const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
    const [rows] = await db.query(
      'SELECT id, action, details, actor, ip_address, created_at FROM audit_logs ORDER BY id DESC LIMIT ?',
      [safeLimit]
    );
    return (rows || []).map((row) => ({
      id: Number(row.id),
      action: String(row.action),
      details: String(row.details),
      actor: String(row.actor || 'admin'),
      ipAddress: String(row.ip_address || ''),
      createdAt: fromMysqlDateTime(row.created_at)
    }));
  }

  return {
    init,
    log,
    listRecent
  };
}

module.exports = {
  createAuditStore
};
