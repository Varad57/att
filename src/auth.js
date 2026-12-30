'use strict';

const crypto = require('crypto');
const { constantTimeEqual, signPayload, verifyPayload } = require('./token');

const ADMIN_COOKIE_NAME = 'admin_token';
const DEVICE_COOKIE_NAME = 'att_device_day';
const ADMIN_TTL_MS = 12 * 60 * 60 * 1000;
const DEVICE_COOKIE_TTL_MS = 48 * 60 * 60 * 1000;

function hashPassword(password) {
  if (typeof password !== 'string' || !password) {
    throw new Error('Password must be a non-empty string');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPasswordHash(candidate, storedHash) {
  if (
    typeof candidate !== 'string' ||
    !candidate ||
    typeof storedHash !== 'string' ||
    !storedHash
  ) {
    return false;
  }
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') {
    return false;
  }
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) {
    return false;
  }
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const candidateBuf = crypto.scryptSync(candidate, salt, 64);
  if (expectedBuf.length !== candidateBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(candidateBuf, expectedBuf);
}

function computePasswordTag(storedHash) {
  if (typeof storedHash !== 'string' || !storedHash) {
    return '';
  }
  return crypto.createHash('sha256').update(storedHash).digest('hex').slice(0, 16);
}

function verifyAdminPassword(candidate, expectedPassword) {
  if (typeof candidate !== 'string' || !candidate) {
    return false;
  }
  return constantTimeEqual(candidate, expectedPassword);
}

function issueAdminToken(appSecret, nowMs = Date.now(), passwordTag = '') {
  const payload = {
    role: 'admin',
    exp: nowMs + ADMIN_TTL_MS
  };
  if (passwordTag) {
    payload.ptag = passwordTag;
  }
  return signPayload(appSecret, payload);
}

function verifyAdminToken(appSecret, token, nowMs = Date.now(), expectedPasswordTag = '') {
  const payload = verifyPayload(appSecret, token);
  if (!payload || payload.role !== 'admin' || typeof payload.exp !== 'number') {
    return false;
  }
  if (expectedPasswordTag && payload.ptag !== expectedPasswordTag) {
    return false;
  }
  return nowMs < payload.exp;
}

function requireAdmin(config, settingsStore = null) {
  return async function adminAuthMiddleware(req, res, next) {
    try {
      const token = req.cookies && req.cookies[ADMIN_COOKIE_NAME];
      const expectedTag = settingsStore ? await settingsStore.getPasswordTag() : '';
      if (!verifyAdminToken(config.appSecret, token, Date.now(), expectedTag)) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      return next();
    } catch (err) {
      return next(err);
    }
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
  hashPassword,
  verifyPasswordHash,
  computePasswordTag,
  verifyAdminPassword,
  issueAdminToken,
  verifyAdminToken,
  requireAdmin,
  issueDeviceDayToken,
  getDeviceDayCookieTypes,
  getCookieOptions
};
