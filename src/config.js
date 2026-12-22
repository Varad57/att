'use strict';

const dotenv = require('dotenv');

const EXAMPLE_ADMIN_PASSWORD = 'change-me-admin-password';
const EXAMPLE_APP_SECRET = 'change-me-to-a-long-random-string';
const EXAMPLE_SUPABASE_URL = 'https://your-project-id.supabase.co';
const EXAMPLE_SUPABASE_SERVICE_ROLE_KEY = 'your-supabase-service-role-key';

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

/**
 * Validate and build application configuration from an environment object.
 * Refuses to start if required secrets or Supabase credentials are missing or still example values.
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

  const supabaseUrlRaw = typeof env.SUPABASE_URL === 'string' ? env.SUPABASE_URL.trim() : '';
  if (
    !supabaseUrlRaw ||
    supabaseUrlRaw === EXAMPLE_SUPABASE_URL ||
    !/^https?:\/\/.+/i.test(supabaseUrlRaw)
  ) {
    throw new Error('SUPABASE_URL must be set to your Supabase project URL');
  }
  let supabaseUrl;
  try {
    // Strip accidental paths like /rest/v1 if copied from Supabase Data API settings
    supabaseUrl = new URL(supabaseUrlRaw).origin;
  } catch {
    throw new Error('SUPABASE_URL must be a valid URL');
  }

  const supabaseServiceRoleKey =
    typeof env.SUPABASE_SERVICE_ROLE_KEY === 'string'
      ? env.SUPABASE_SERVICE_ROLE_KEY.trim()
      : '';
  if (
    !supabaseServiceRoleKey ||
    supabaseServiceRoleKey === EXAMPLE_SUPABASE_SERVICE_ROLE_KEY
  ) {
    throw new Error('SUPABASE_SERVICE_ROLE_KEY must be set and changed from the example value');
  }

  const timezone = (env.TIMEZONE && String(env.TIMEZONE).trim()) || 'Asia/Kolkata';
  try {
    Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date());
  } catch {
    throw new Error(`Invalid TIMEZONE: ${timezone}`);
  }

  const publicBaseUrlRaw = typeof env.PUBLIC_BASE_URL === 'string' ? env.PUBLIC_BASE_URL.trim() : '';
  const publicBaseUrl = publicBaseUrlRaw ? publicBaseUrlRaw.replace(/\/+$/, '') : '';

  return {
    adminPassword,
    appSecret,
    supabaseUrl,
    supabaseServiceRoleKey,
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
    port: parsePositiveNumber(env.PORT, 'PORT', 3000),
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
  EXAMPLE_SUPABASE_URL,
  EXAMPLE_SUPABASE_SERVICE_ROLE_KEY,
  parseConfig,
  loadConfig
};
