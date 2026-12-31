'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const SCHEMA_PATH = path.resolve(__dirname, '..', 'sql', 'mysql-schema.sql');
const schemaPromises = new WeakMap();

/**
 * Create a MySQL 8 connection pool using mysql2/promise.
 */
function createDbPool(config) {
  const db = config.db || {};
  return mysql.createPool({
    host: db.host || '127.0.0.1',
    port: db.port || 3306,
    user: db.user,
    password: db.password,
    database: db.database,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    timezone: 'Z',
    dateStrings: true
  });
}

function splitSqlStatements(sql) {
  return sql
    .split(/;\s*(?:\r?\n|$)/)
    .map((stmt) =>
      stmt
        .split(/\r?\n/)
        .filter((line) => !line.trim().startsWith('--'))
        .join('\n')
        .trim()
    )
    .filter(Boolean);
}

/**
 * Run idempotent DDL statements from sql/mysql-schema.sql once per pool/db instance.
 */
function ensureSchema(db) {
  if (!db) {
    return Promise.resolve();
  }
  const existing = schemaPromises.get(db);
  if (existing) {
    return existing;
  }

  const run = (async () => {
    if (typeof db.ensureSchema === 'function') {
      await db.ensureSchema();
      return;
    }
    const sql = fs.readFileSync(SCHEMA_PATH, 'utf8');
    const statements = splitSqlStatements(sql);
    for (const stmt of statements) {
      await db.query(stmt);
    }

    // Backfill Phase 2.5 columns for existing allowed_employees tables safely on MySQL 8 & MariaDB
    const [cols] = await db.query(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'allowed_employees'"
    );
    const colNames = new Set((cols || []).map((c) => String(c.COLUMN_NAME).toLowerCase()));
    if (!colNames.has('email')) {
      await db.query(
        "ALTER TABLE allowed_employees ADD COLUMN email VARCHAR(160) NOT NULL DEFAULT ''"
      );
    }
    if (!colNames.has('report_token')) {
      await db.query(
        "ALTER TABLE allowed_employees ADD COLUMN report_token VARCHAR(64) NOT NULL DEFAULT ''"
      );
    }
    if (!colNames.has('access_pin')) {
      await db.query(
        "ALTER TABLE allowed_employees ADD COLUMN access_pin VARCHAR(16) NOT NULL DEFAULT ''"
      );
    }
    if (!colNames.has('monthly_salary')) {
      await db.query(
        'ALTER TABLE allowed_employees ADD COLUMN monthly_salary DECIMAL(12,2) NOT NULL DEFAULT 0.00'
      );
    }

    const [settingsCols] = await db.query(
      "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'company_settings'"
    );
    const settingsColNames = new Set(
      (settingsCols || []).map((c) => String(c.COLUMN_NAME).toLowerCase())
    );
    if (!settingsColNames.has('employee_report_pin')) {
      await db.query(
        "ALTER TABLE company_settings ADD COLUMN employee_report_pin VARCHAR(16) NOT NULL DEFAULT ''"
      );
    }
  })();

  const tracked = run.catch((err) => {
    schemaPromises.delete(db);
    throw err;
  });
  schemaPromises.set(db, tracked);
  return tracked;
}

/**
 * Execute an async callback inside a MySQL transaction.
 */
async function withTransaction(db, fn) {
  if (typeof db.withTransaction === 'function') {
    return db.withTransaction(fn);
  }
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (err) {
    try {
      await conn.rollback();
    } catch {
      // Ignore rollback errors after original failure
    }
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Convert a millisecond timestamp, Date, or ISO string to MySQL DATETIME(3) UTC string.
 */
function toMysqlDateTime(value) {
  const date = value instanceof Date ? value : new Date(value);
  return date.toISOString().slice(0, 23).replace('T', ' ');
}

/**
 * Convert a MySQL DATETIME string or Date object to a UTC ISO-8601 string.
 */
function fromMysqlDateTime(value) {
  if (!value) {
    return null;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  const str = String(value).trim();
  if (!str) {
    return null;
  }
  if (str.includes('T') && (str.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(str))) {
    return new Date(str).toISOString();
  }
  return new Date(`${str.replace(' ', 'T')}Z`).toISOString();
}

module.exports = {
  createDbPool,
  ensureSchema,
  withTransaction,
  toMysqlDateTime,
  fromMysqlDateTime
};
