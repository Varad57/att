'use strict';

const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');
const QRCode = require('qrcode');

const { isValidCoords, haversineDistanceMeters } = require('./geo');
const { getSlot, generateQrToken, verifyQrToken } = require('./token');
const { getTodayDateString } = require('./excel');
const { PUNCH_TYPES, PUNCH_LABELS } = require('./attendance');
const {
  ADMIN_COOKIE_NAME,
  verifyAdminPassword,
  issueAdminToken,
  requireAdmin,
  getCookieOptions
} = require('./auth');
const {
  WEBAUTHN_REG_COOKIE,
  WEBAUTHN_AUTH_COOKIE,
  CHALLENGE_TTL_MS,
  getRelyingParty,
  issueChallengeToken,
  verifyChallengeToken,
  createRegistrationOptions,
  verifyRegistration,
  createAuthenticationOptions,
  verifyAuthentication
} = require('./webauthn');

const NAME_PATTERN = /^[\p{L}\p{M} .'-]+$/u;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function createLimiter(max, windowMs, enabled) {
  if (!enabled) {
    return (req, res, next) => next();
  }
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => {
      res.status(429).json({ error: 'Too many requests, please try again later' });
    }
  });
}

function resolveBaseUrl(req, config) {
  if (config.publicBaseUrl) {
    return config.publicBaseUrl;
  }
  const host = req.get('host');
  return `${req.protocol}://${host}`;
}

function parseNumberField(value, fallback) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const num = Number(value);
  return Number.isFinite(num) ? num : NaN;
}

function isValidEmployeeName(name) {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  return trimmed.length >= 2 && trimmed.length <= 60 && NAME_PATTERN.test(trimmed);
}

/**
 * Create the configured Express application.
 */
function createApp(config, services, options = {}) {
  const { sessionStore, employeeStore } = services;
  const attendanceStore = services.attendanceStore || services.excelStore;
  const enableRateLimit = options.disableRateLimit !== true;

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'"
    );
    next();
  });

  app.use(express.json({ limit: '32kb' }));
  app.use(cookieParser());

  const publicDir = path.resolve(__dirname, '..', 'public');
  app.use(express.static(publicDir));

  const qrLimiter = createLimiter(60, 60 * 1000, enableRateLimit);
  const attendanceLimiter = createLimiter(20, 60 * 1000, enableRateLimit);
  const registerLimiter = createLimiter(15, 60 * 1000, enableRateLimit);
  const loginLimiter = createLimiter(5, 60 * 1000, enableRateLimit);

  // Public: GET /api/qr
  app.get('/api/qr', qrLimiter, async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const nowMs = Date.now();
      const session = await sessionStore.ensureActiveSession(
        {
          lat: config.companyLat,
          lng: config.companyLng,
          radius: config.radiusMeters
        },
        nowMs
      );
      if (!session) {
        return res.json({ open: false });
      }

      const nowSeconds = Math.floor(nowMs / 1000);
      const slot = getSlot(nowSeconds, config.qrRotateSeconds);
      const token = generateQrToken(session.secret, session.id, slot);
      const baseUrl = resolveBaseUrl(req, config);
      const requestedType = typeof req.query.p === 'string' ? req.query.p.trim() : '';
      const punchParam = PUNCH_TYPES.includes(requestedType)
        ? `&p=${encodeURIComponent(requestedType)}`
        : '';
      const attendUrl = `${baseUrl}/attend.html?s=${encodeURIComponent(session.id)}&t=${encodeURIComponent(token)}${punchParam}`;
      const qrDataUrl = await QRCode.toDataURL(attendUrl, { width: 360, margin: 2 });
      const secondsLeft = Math.max(0, Math.ceil((Date.parse(session.endsAt) - nowMs) / 1000));

      return res.json({
        open: true,
        alwaysOpen: true,
        qrDataUrl,
        secondsLeft,
        sessionEndsAt: session.endsAt
      });
    } catch (err) {
      return next(err);
    }
  });

  // Public: one-time passkey registration info
  app.get('/api/register/info', registerLimiter, async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const token = typeof req.query.t === 'string' ? req.query.t.trim() : '';
      const employee = await employeeStore.getEmployeeByRegToken(token);
      if (!employee) {
        return res.status(404).json({ error: 'Registration link is invalid, already used, or expired.' });
      }
      return res.json({ name: employee.name });
    } catch (err) {
      return next(err);
    }
  });

  // Public: start WebAuthn passkey registration
  app.post('/api/webauthn/register/options', registerLimiter, async (req, res, next) => {
    try {
      const { token } = req.body || {};
      const employee = await employeeStore.getEmployeeByRegToken(token);
      if (!employee) {
        return res.status(404).json({ error: 'Registration link is invalid, already used, or expired.' });
      }

      const rp = getRelyingParty(req, config);
      const regOptions = await createRegistrationOptions({
        rpName: rp.rpName,
        rpID: rp.rpID,
        employee
      });

      const challengeCookie = issueChallengeToken(config.appSecret, 'webauthn-reg', {
        employeeId: employee.id,
        challenge: regOptions.challenge
      });
      res.cookie(
        WEBAUTHN_REG_COOKIE,
        challengeCookie,
        getCookieOptions(CHALLENGE_TTL_MS, Boolean(req.secure))
      );

      return res.json(regOptions);
    } catch (err) {
      return next(err);
    }
  });

  // Public: verify WebAuthn passkey registration and consume one-time link
  app.post('/api/webauthn/register/verify', registerLimiter, async (req, res, next) => {
    try {
      const { token, credential } = req.body || {};
      const challengeCookie = req.cookies && req.cookies[WEBAUTHN_REG_COOKIE];
      res.clearCookie(WEBAUTHN_REG_COOKIE, getCookieOptions(undefined, Boolean(req.secure)));

      const challengePayload = verifyChallengeToken(
        config.appSecret,
        challengeCookie,
        'webauthn-reg'
      );
      if (!challengePayload) {
        return res.status(400).json({ error: 'Registration session expired. Please try again.' });
      }

      const employee = await employeeStore.getEmployeeByRegToken(token);
      if (!employee || employee.id !== challengePayload.employeeId) {
        return res.status(404).json({ error: 'Registration link is invalid, already used, or expired.' });
      }

      const rp = getRelyingParty(req, config);
      let verifiedCred = null;
      try {
        verifiedCred = await verifyRegistration({
          response: credential,
          expectedChallenge: challengePayload.challenge,
          expectedOrigin: rp.origin,
          expectedRPID: rp.rpID
        });
      } catch (_verifyErr) {
        return res.status(400).json({ error: 'Passkey verification failed. Please try again.' });
      }

      if (!verifiedCred) {
        return res.status(400).json({ error: 'Passkey verification failed. Please try again.' });
      }

      await employeeStore.completeRegistration(employee.id, verifiedCred);
      return res.json({ ok: true, name: employee.name });
    } catch (err) {
      if (err.statusCode) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      return next(err);
    }
  });

  // Public: start WebAuthn biometric assertion for daily attendance
  app.post('/api/webauthn/auth/options', attendanceLimiter, async (req, res, next) => {
    try {
      const { sessionId, token } = req.body || {};
      const session = await sessionStore.getSessionById(sessionId);
      if (!session || !sessionStore.isOpen(session)) {
        return res.status(400).json({ error: 'Session is closed' });
      }

      const nowSeconds = Math.floor(Date.now() / 1000);
      if (!verifyQrToken(session.secret, session.id, token, nowSeconds, config.qrRotateSeconds)) {
        return res.status(400).json({ error: 'QR expired, please scan again' });
      }

      const rp = getRelyingParty(req, config);
      const authOptions = await createAuthenticationOptions({ rpID: rp.rpID });

      const challengeCookie = issueChallengeToken(config.appSecret, 'webauthn-auth', {
        challenge: authOptions.challenge
      });
      res.cookie(
        WEBAUTHN_AUTH_COOKIE,
        challengeCookie,
        getCookieOptions(CHALLENGE_TTL_MS, Boolean(req.secure))
      );

      return res.json(authOptions);
    } catch (err) {
      return next(err);
    }
  });

  // Public: POST /api/attendance (Passkey verified)
  app.post('/api/attendance', attendanceLimiter, async (req, res, next) => {
    try {
      const { sessionId, token, punchType, assertion, lat, lng, accuracy } = req.body || {};
      const challengeCookie = req.cookies && req.cookies[WEBAUTHN_AUTH_COOKIE];
      res.clearCookie(WEBAUTHN_AUTH_COOKIE, getCookieOptions(undefined, Boolean(req.secure)));

      // 1. Session exists and is open
      const session = await sessionStore.getSessionById(sessionId);
      if (!session || !sessionStore.isOpen(session)) {
        return res.status(400).json({ error: 'Session is closed' });
      }

      // 2. QR token is valid
      const nowSeconds = Math.floor(Date.now() / 1000);
      if (!verifyQrToken(session.secret, session.id, token, nowSeconds, config.qrRotateSeconds)) {
        return res.status(400).json({ error: 'QR expired, please scan again' });
      }

      // 3. Punch type validation
      const normalizedPunchType = typeof punchType === 'string' ? punchType.trim() : '';
      if (!PUNCH_TYPES.includes(normalizedPunchType)) {
        return res.status(400).json({
          error: 'Please select in-time, out-time, lunch-out-time, or lunch-in-time'
        });
      }

      // 4. WebAuthn Passkey verification -> identifies employee
      const challengePayload = verifyChallengeToken(
        config.appSecret,
        challengeCookie,
        'webauthn-auth'
      );
      if (!challengePayload) {
        return res.status(400).json({ error: 'Biometric prompt expired. Please tap Mark attendance again.' });
      }

      if (!assertion || typeof assertion !== 'object' || typeof assertion.id !== 'string') {
        return res.status(400).json({ error: 'Biometric passkey verification is required.' });
      }

      const employee = await employeeStore.getEmployeeByCredentialId(assertion.id);
      if (!employee || !employee.publicKey) {
        return res.status(401).json({
          error: 'Unrecognized passkey. Ask your admin for a registration link to register this phone.'
        });
      }

      const rp = getRelyingParty(req, config);
      let authResult = null;
      try {
        authResult = await verifyAuthentication({
          response: assertion,
          expectedChallenge: challengePayload.challenge,
          expectedOrigin: rp.origin,
          expectedRPID: rp.rpID,
          employee
        });
      } catch (_authErr) {
        return res.status(401).json({ error: 'Biometric verification failed. Please try again.' });
      }

      if (!authResult) {
        return res.status(401).json({ error: 'Biometric verification failed. Please try again.' });
      }

      // 5. lat and lng are valid numbers in range
      if (!isValidCoords(lat, lng)) {
        return res.status(400).json({ error: 'Invalid location coordinates' });
      }

      // 6. Reported GPS accuracy is at most MAX_ACCURACY_METERS
      if (
        typeof accuracy !== 'number' ||
        !Number.isFinite(accuracy) ||
        accuracy < 0 ||
        accuracy > config.maxAccuracyMeters
      ) {
        return res.status(400).json({
          error: 'Location is not accurate enough, move near a window or outdoors and try again'
        });
      }

      // 7. Distance to company location is at most session radius
      const distanceMeters = haversineDistanceMeters(lat, lng, session.lat, session.lng);
      if (distanceMeters > session.radius) {
        return res.status(403).json({
          error: `You are ${Math.round(distanceMeters)} m away; you must be within ${session.radius} m`
        });
      }

      // 8. Enforce 1 punch per type per employee per day in Postgres
      const result = await attendanceStore.appendAttendanceIfAllowed({
        name: employee.name,
        employeeId: employee.id,
        punchType: normalizedPunchType,
        lat,
        lng,
        distanceMeters,
        accuracy,
        deviceId: employee.credentialId,
        sessionId: session.id,
        maxDaily: config.maxDailyPerDevice
      });

      if (result.duplicateType) {
        return res.status(409).json({
          error: `${PUNCH_LABELS[normalizedPunchType]} attendance already marked today for ${employee.name}`
        });
      }
      if (result.limitReached) {
        return res.status(409).json({
          error: `Daily attendance limit (${config.maxDailyPerDevice}) reached for ${employee.name}`
        });
      }

      await employeeStore.updateCredentialCounter(employee.id, authResult.newCounter);

      return res.status(201).json({
        ok: true,
        row: {
          date: result.row.date,
          time: result.row.time,
          punchType: result.row.punchType,
          name: result.row.name,
          distance: result.row.distance
        }
      });
    } catch (err) {
      return next(err);
    }
  });

  // Admin auth
  app.post('/api/admin/login', loginLimiter, (req, res) => {
    const { password } = req.body || {};
    if (!verifyAdminPassword(password, config.adminPassword)) {
      return res.status(401).json({ error: 'Invalid password' });
    }
    const token = issueAdminToken(config.appSecret);
    res.cookie(ADMIN_COOKIE_NAME, token, getCookieOptions(undefined, Boolean(req.secure)));
    return res.json({ ok: true });
  });

  app.post('/api/admin/logout', (req, res) => {
    res.clearCookie(ADMIN_COOKIE_NAME, getCookieOptions(undefined, Boolean(req.secure)));
    return res.json({ ok: true });
  });

  const adminAuth = requireAdmin(config);

  // Admin: current state helper for dashboard refresh
  app.get('/api/admin/session', adminAuth, async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const active = await sessionStore.ensureActiveSession({
        lat: config.companyLat,
        lng: config.companyLng,
        radius: config.radiusMeters
      });
      return res.json({
        activeSession: active
          ? {
              id: active.id,
              startedAt: active.startedAt,
              endsAt: active.endsAt,
              lat: active.lat,
              lng: active.lng,
              radius: active.radius
            }
          : null,
        defaults: {
          lat: config.companyLat,
          lng: config.companyLng,
          radius: config.radiusMeters
        },
        publicBaseUrl: config.publicBaseUrl || '',
        today: getTodayDateString(config.timezone)
      });
    } catch (err) {
      return next(err);
    }
  });

  // Admin: update office location and allowed radius for the always-open session
  app.put('/api/admin/settings', adminAuth, async (req, res, next) => {
    try {
      const body = req.body || {};
      const lat = parseNumberField(body.lat, config.companyLat);
      const lng = parseNumberField(body.lng, config.companyLng);
      const radius = parseNumberField(body.radius, config.radiusMeters);

      if (!isValidCoords(lat, lng)) {
        return res.status(400).json({ error: 'Valid company latitude and longitude are required' });
      }
      if (!Number.isFinite(radius) || radius <= 0) {
        return res.status(400).json({ error: 'Allowed radius must be a positive number' });
      }

      const session = await sessionStore.upsertAlwaysOpenSettings({ lat, lng, radius });
      return res.json({
        ok: true,
        session: {
          id: session.id,
          lat: session.lat,
          lng: session.lng,
          radius: session.radius
        }
      });
    } catch (err) {
      if (err.statusCode) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      return next(err);
    }
  });

  // Admin: employee & passkey management
  app.get('/api/admin/employees', adminAuth, async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const employees = await employeeStore.listEmployees();
      return res.json({ employees });
    } catch (err) {
      return next(err);
    }
  });

  app.post('/api/admin/employees', adminAuth, async (req, res, next) => {
    try {
      const { name } = req.body || {};
      if (!isValidEmployeeName(name)) {
        return res.status(400).json({
          error:
            'Employee name must be 2 to 60 characters and contain only letters, spaces, dot, apostrophe, or hyphen'
        });
      }
      const { employee, regToken } = await employeeStore.createEmployeeWithRegToken(name.trim());
      const registrationUrl = `${resolveBaseUrl(req, config)}/register.html?t=${encodeURIComponent(regToken)}`;
      return res.status(201).json({ employee, registrationUrl });
    } catch (err) {
      return next(err);
    }
  });

  app.post('/api/admin/employees/:id/reset-link', adminAuth, async (req, res, next) => {
    try {
      const { employee, regToken } = await employeeStore.regenerateRegToken(req.params.id);
      const registrationUrl = `${resolveBaseUrl(req, config)}/register.html?t=${encodeURIComponent(regToken)}`;
      return res.json({ employee, registrationUrl });
    } catch (err) {
      if (err.statusCode) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      return next(err);
    }
  });

  app.delete('/api/admin/employees/:id', adminAuth, async (req, res, next) => {
    try {
      const result = await employeeStore.deleteEmployee(req.params.id);
      return res.json(result);
    } catch (err) {
      if (err.statusCode) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      return next(err);
    }
  });

  // Admin: attendance JSON list
  app.get('/api/admin/attendance', adminAuth, async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const date = typeof req.query.date === 'string' ? req.query.date.trim() : '';
      const type = typeof req.query.type === 'string' ? req.query.type.trim() : '';
      if (date && !DATE_PATTERN.test(date)) {
        return res.status(400).json({ error: 'Invalid date format, expected YYYY-MM-DD' });
      }
      if (type && !PUNCH_TYPES.includes(type)) {
        return res.status(400).json({ error: 'Invalid attendance type filter' });
      }
      const rows = await attendanceStore.getRows({
        date: date || undefined,
        punchType: type || undefined
      });
      return res.json({ rows });
    } catch (err) {
      return next(err);
    }
  });

  // Admin: Excel export
  app.get('/api/admin/export', adminAuth, async (req, res, next) => {
    try {
      const date = typeof req.query.date === 'string' ? req.query.date.trim() : '';
      const type = typeof req.query.type === 'string' ? req.query.type.trim() : '';
      if (date && !DATE_PATTERN.test(date)) {
        return res.status(400).json({ error: 'Invalid date format, expected YYYY-MM-DD' });
      }
      if (type && !PUNCH_TYPES.includes(type)) {
        return res.status(400).json({ error: 'Invalid attendance type filter' });
      }
      const buffer = await attendanceStore.exportBuffer({
        date: date || undefined,
        punchType: type || undefined
      });
      const filename = type
        ? `attendance-${date || 'all'}-${type}.xlsx`
        : `attendance-${date || 'all'}.xlsx`;
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      );
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Cache-Control', 'no-store');
      return res.send(buffer);
    } catch (err) {
      return next(err);
    }
  });

  // Body parser & generic error handler
  app.use((err, req, res, _next) => {
    if (err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Request payload too large' });
    }
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
      return res.status(400).json({ error: 'Invalid JSON body' });
    }
    console.error('Unhandled server error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}

module.exports = {
  createApp
};
