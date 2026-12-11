'use strict';

const { constantTimeEqual, signPayload, verifyPayload } = require('./token');

const ADMIN_COOKIE_NAME = 'admin_token';
const DEVICE_COOKIE_NAME = 'att_device_day';
const ADMIN_TTL_MS = 12 * 60 * 60 * 1000;
const DEVICE_COOKIE_TTL_MS = 48 * 60 * 60 * 1000;

function verifyAdminPassword(candidate, expectedPassword) {
  if (typeof candidate !== 'string' || !candidate) {
    return false;
  }
  return constantTimeEqual(candidate, expectedPassword);
}

function issueAdminToken(appSecret, nowMs = Date.now()) {
  return signPayload(appSecret, {
    role: 'admin',
    exp: nowMs + ADMIN_TTL_MS
  });
}

function verifyAdminToken(appSecret, token, nowMs = Date.now()) {
  const payload = verifyPayload(appSecret, token);
  if (!payload || payload.role !== 'admin' || typeof payload.exp !== 'number') {
    return false;
  }
  return nowMs < payload.exp;
}

function requireAdmin(config) {
  return function adminAuthMiddleware(req, res, next) {
    const token = req.cookies && req.cookies[ADMIN_COOKIE_NAME];
    if (!verifyAdminToken(config.appSecret, token)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    return next();
  };
}

function issueDeviceDayToken(appSecret, dateStr, markedTypes = []) {
  return signPayload(appSecret, {
    type: 'device-day',
    date: dateStr,
    types: Array.isArray(markedTypes) ? markedTypes : []
  });
}

function getDeviceDayCookieTypes(appSecret, cookies, todayDateStr) {
  const token = cookies && cookies[DEVICE_COOKIE_NAME];
  const payload = verifyPayload(appSecret, token);
  if (!payload || payload.type !== 'device-day' || payload.date !== todayDateStr) {
    return [];
  }
  if (Array.isArray(payload.types)) {
    return payload.types.filter((t) => typeof t === 'string');
  }
  return [];
}

function getCookieOptions(maxAge, secure = false) {
  const opts = {
    httpOnly: true,
    sameSite: 'strict',
    path: '/'
  };
  if (secure) {
    opts.secure = true;
  }
  if (typeof maxAge === 'number') {
    opts.maxAge = maxAge;
  }
  return opts;
}

module.exports = {
  ADMIN_COOKIE_NAME,
  DEVICE_COOKIE_NAME,
  ADMIN_TTL_MS,
  DEVICE_COOKIE_TTL_MS,
  verifyAdminPassword,
  issueAdminToken,
  verifyAdminToken,
  requireAdmin,
  issueDeviceDayToken,
  getDeviceDayCookieTypes,
  getCookieOptions
};
