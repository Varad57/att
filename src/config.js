'use strict';

const dotenv = require('dotenv');

const EXAMPLE_ADMIN_PASSWORD = 'change-me-admin-password';
const EXAMPLE_APP_SECRET = 'change-me-to-a-long-random-string';
const EXAMPLE_DB_USER = 'change-me-db-user';
const EXAMPLE_DB_PASSWORD = 'change-me-db-password';
const EXAMPLE_DB_NAME = 'change-me-db-name';

function parsePositiveNumber(raw, name, defaultValue) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return defaultValue;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number`);
  }
  return value;
}

function parseOptionalCoord(raw, name, min, max) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return null;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${name} must be a number between ${min} and ${max}`);
  }
  return value;
}

function parseListenPort(raw, defaultValue = 3000) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return defaultValue;
  }
  const trimmed = String(raw).trim();
  if (/^\d+$/.test(trimmed)) {
    const port = Number(trimmed);
    if (port > 0 && port <= 65535) {
      return port;
    }
    throw new Error('PORT must be a positive port number (1-65535)');
  }
  // Support Unix domain socket / named-pipe strings injected by cPanel Passenger or IIS
  return trimmed;
}

/**
 * Validate and build application configuration from an environment object.
 * Refuses to start if required secrets or MySQL database settings are missing or still example values.
 */
function parseConfig(env = process.env) {
  const adminPassword = typeof env.ADMIN_PASSWORD === 'string' ? env.ADMIN_PASSWORD.trim() : '';
  if (!adminPassword || adminPassword === EXAMPLE_ADMIN_PASSWORD) {
    throw new Error('ADMIN_PASSWORD must be set and changed from the example value');
  }

  const appSecret = typeof env.APP_SECRET === 'string' ? env.APP_SECRET.trim() : '';
  if (!appSecret || appSecret === EXAMPLE_APP_SECRET) {
    throw new Error('APP_SECRET must be set and changed from the example value');
  }

  const databaseUrlRaw = typeof env.DATABASE_URL === 'string' ? env.DATABASE_URL.trim() : '';
  let dbConfig;
  if (databaseUrlRaw) {
    let parsedUrl;
    try {
      parsedUrl = new URL(databaseUrlRaw);
    } catch {
      throw new Error('DATABASE_URL must be a valid MySQL URL (mysql://user:pass@host:3306/dbname)');
    }
    if (parsedUrl.protocol !== 'mysql:') {
      throw new Error('DATABASE_URL must use the mysql:// protocol');
    }
    const dbName = parsedUrl.pathname.replace(/^\/+/, '');
    if (!dbName) {
      throw new Error('DATABASE_URL must include a database name');
    }
    dbConfig = {
      url: databaseUrlRaw,
      host: parsedUrl.hostname || '127.0.0.1',
      port: parsedUrl.port ? Number(parsedUrl.port) : 3306,
      user: decodeURIComponent(parsedUrl.username || ''),
      password: decodeURIComponent(parsedUrl.password || ''),
      database: dbName
    };
  } else {
    const dbHost = (typeof env.DB_HOST === 'string' ? env.DB_HOST.trim() : '') || '127.0.0.1';
    const dbPort = parsePositiveNumber(env.DB_PORT, 'DB_PORT', 3306);
    const dbUser = typeof env.DB_USER === 'string' ? env.DB_USER.trim() : '';
    const dbPassword = typeof env.DB_PASSWORD === 'string' ? env.DB_PASSWORD : '';
    const dbName = typeof env.DB_NAME === 'string' ? env.DB_NAME.trim() : '';

    if (!dbUser || dbUser === EXAMPLE_DB_USER) {
      throw new Error('DB_USER must be set and changed from the example value');
    }
    if (dbPassword === EXAMPLE_DB_PASSWORD) {
      throw new Error('DB_PASSWORD must be changed from the example value');
    }
    if (!dbName || dbName === EXAMPLE_DB_NAME) {
      throw new Error('DB_NAME must be set and changed from the example value');
    }
    dbConfig = {
      url: '',
      host: dbHost,
      port: dbPort,
      user: dbUser,
      password: dbPassword,
      database: dbName
    };
  }

  const timezone = (env.TIMEZONE && String(env.TIMEZONE).trim()) || 'Asia/Kolkata';
  try {
    Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date());
  } catch {
    throw new Error(`Invalid TIMEZONE: ${timezone}`);
  }

  const publicBaseUrlRaw = typeof env.PUBLIC_BASE_URL === 'string' ? env.PUBLIC_BASE_URL.trim() : '';
  const publicBaseUrl = publicBaseUrlRaw ? publicBaseUrlRaw.replace(/\/+$/, '') : '';
  const companyName =
    (typeof env.COMPANY_NAME === 'string' ? env.COMPANY_NAME.trim() : '') || 'Daily Attendance';

  return {
    adminPassword,
    appSecret,
    db: dbConfig,
    companyName,
    companyLat: parseOptionalCoord(env.COMPANY_LAT, 'COMPANY_LAT', -90, 90),
    companyLng: parseOptionalCoord(env.COMPANY_LNG, 'COMPANY_LNG', -180, 180),
    radiusMeters: parsePositiveNumber(env.RADIUS_METERS, 'RADIUS_METERS', 100),
    sessionMinutes: parsePositiveNumber(env.SESSION_MINUTES, 'SESSION_MINUTES', 20),
    qrStatic:
      typeof env.QR_STATIC === 'string'
        ? env.QR_STATIC.trim().toLowerCase() !== 'false'
        : true,
    qrRotateSeconds: parsePositiveNumber(env.QR_ROTATE_SECONDS, 'QR_ROTATE_SECONDS', 30),
    maxAccuracyMeters: parsePositiveNumber(env.MAX_ACCURACY_METERS, 'MAX_ACCURACY_METERS', 100),
    maxDailyPerDevice: parsePositiveNumber(
      env.MAX_DAILY_ATTENDANCE_PER_DEVICE,
      'MAX_DAILY_ATTENDANCE_PER_DEVICE',
      4
    ),
    timezone,
    port: parseListenPort(env.PORT, 3000),
    publicBaseUrl
  };
}

/**
 * Load .env from project root (if present) and parse configuration.
 */
function loadConfig(envPath) {
  dotenv.config(envPath ? { path: envPath } : undefined);
  return parseConfig(process.env);
}

module.exports = {
  EXAMPLE_ADMIN_PASSWORD,
  EXAMPLE_APP_SECRET,
  EXAMPLE_DB_USER,
  EXAMPLE_DB_PASSWORD,
  EXAMPLE_DB_NAME,
  parseConfig,
  loadConfig
};
