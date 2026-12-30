'use strict';

const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');
const QRCode = require('qrcode');

const { isValidCoords, haversineDistanceMeters } = require('./geo');
const { ensureSchema } = require('./db');
const {
  getSlot,
  generateQrToken,
  generateStaticQrToken,
  verifyStaticQrToken,
  verifyQrToken
} = require('./token');
const { getTodayDateString, computeMonthlySummary } = require('./excel');
const {
  PUNCH_SEQUENCE,
  PUNCH_TYPES,
  PUNCH_LABELS,
  getNextRequiredPunchType
} = require('./attendance');
const { MONTH_PATTERN, getMonthRange } = require('./holidays');
const { cleanDisplayName, isValidEmployeeName } = require('./employees');
const {
  ADMIN_COOKIE_NAME,
  DEVICE_COOKIE_NAME,
  DEVICE_COOKIE_TTL_MS,
  verifyAdminPassword,
  issueAdminToken,
  requireAdmin,
  issueDeviceDayToken,
  getDeviceDayCookieTypes,
  getCookieOptions
} = require('./auth');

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

function resolveBasePath(publicBaseUrl) {
  if (!publicBaseUrl) {
    return '';
  }
  try {
    const pathname = new URL(publicBaseUrl).pathname.replace(/\/+$/, '');
    return pathname === '/' ? '' : pathname;
  } catch {
    return '';
  }
}

function parseNumberField(value, fallback) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const num = Number(value);
  return Number.isFinite(num) ? num : NaN;
}

async function validateSessionAndToken(sessionStore, config, sessionId, token) {
  const session = await sessionStore.getSessionById(sessionId);
  if (!session || !sessionStore.isOpen(session)) {
    return { error: 'Session is closed', session: null };
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  const isValidToken = config.qrStatic
    ? verifyStaticQrToken(session.secret, session.id, token)
    : verifyQrToken(session.secret, session.id, token, nowSeconds, config.qrRotateSeconds);
  if (!isValidToken) {
    return { error: 'QR expired, please scan again', session: null };
  }

  return { error: null, session };
}

/**
 * Create the configured Express application.
 */
function createApp(config, services, options = {}) {
  const { db, sessionStore, holidayStore, employeeStore } = services;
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

  app.use(express.json({ limit: '10kb' }));
  app.use(cookieParser());

  const basePath = resolveBasePath(config.publicBaseUrl);
  if (basePath) {
    app.use((req, res, next) => {
      const pathOnly = req.originalUrl.split('?')[0];
      if (pathOnly === basePath) {
        const q = req.originalUrl.includes('?')
          ? req.originalUrl.slice(req.originalUrl.indexOf('?'))
          : '';
        return res.redirect(301, `${basePath}/${q}`);
      }
      if (
        req.url === basePath ||
        req.url.startsWith(`${basePath}/`) ||
        req.url.startsWith(`${basePath}?`)
      ) {
        req.url = req.url.slice(basePath.length) || '/';
      }
      return next();
    });
  }

  const publicDir = path.resolve(__dirname, '..', 'public');
  app.use(express.static(publicDir));

  const qrLimiter = createLimiter(60, 60 * 1000, enableRateLimit);
  const attendanceLimiter = createLimiter(20, 60 * 1000, enableRateLimit);
  const loginLimiter = createLimiter(5, 60 * 1000, enableRateLimit);

  // Public: GET /api/health
  app.get('/api/health', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (db) {
        await ensureSchema(db);
        await db.query('SELECT 1');
      }
      return res.json({
        ok: true,
        db: db ? 'ok' : 'unconfigured',
        companyName: config.companyName
      });
    } catch (err) {
      console.error('Health check failed:', err.message);
      return res.status(503).json({ ok: false, error: 'Database unavailable' });
    }
  });

  if (db) {
    app.use('/api', async (_req, _res, next) => {
      try {
        await ensureSchema(db);
        return next();
      } catch (err) {
        return next(err);
      }
    });
  }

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
      const token = config.qrStatic
        ? generateStaticQrToken(session.secret, session.id)
        : generateQrToken(session.secret, session.id, getSlot(nowSeconds, config.qrRotateSeconds));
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
        staticQr: config.qrStatic,
        qrDataUrl,
        secondsLeft,
        sessionEndsAt: session.endsAt
      });
    } catch (err) {
      return next(err);
    }
  });

  // Public: GET /api/attendance/status
  app.get('/api/attendance/status', qrLimiter, async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const sessionId = typeof req.query.s === 'string' ? req.query.s.trim() : '';
      const token = typeof req.query.t === 'string' ? req.query.t.trim() : '';
      const deviceId = typeof req.query.d === 'string' ? req.query.d.trim() : '';

      const { error } = await validateSessionAndToken(sessionStore, config, sessionId, token);
      if (error) {
        return res.status(400).json({ error });
      }

      const todayDate = getTodayDateString(config.timezone);
      const cookieTypes = getDeviceDayCookieTypes(config.appSecret, req.cookies, todayDate);
      const dbTypes =
        deviceId && deviceId.length <= 100
          ? await attendanceStore.getDevicePunchTypes(deviceId, todayDate)
          : [];
      const markedTypes = PUNCH_SEQUENCE.filter(
        (type) => cookieTypes.includes(type) || dbTypes.includes(type)
      );
      const nextType =
        markedTypes.length >= config.maxDailyPerDevice
          ? null
          : getNextRequiredPunchType(markedTypes);

      return res.json({
        ok: true,
        sequence: PUNCH_SEQUENCE,
        markedTypes,
        nextType
      });
    } catch (err) {
      return next(err);
    }
  });

  // Public: POST /api/attendance
  app.post('/api/attendance', attendanceLimiter, async (req, res, next) => {
    try {
      const { sessionId, token, name, punchType, deviceId, lat, lng, accuracy } = req.body || {};

      // 1. Name validation
      const trimmedName = cleanDisplayName(name);
      if (!isValidEmployeeName(trimmedName)) {
        return res.status(400).json({
          error:
            'Name must be 2 to 60 characters and contain only letters, spaces, dot, apostrophe, or hyphen'
        });
      }

      // 1b. Punch type validation
      const normalizedPunchType = typeof punchType === 'string' ? punchType.trim() : '';
      if (!PUNCH_TYPES.includes(normalizedPunchType)) {
        return res.status(400).json({
          error: 'Please select in-time, out-time, lunch-out-time, or lunch-in-time'
        });
      }

      // 2 & 3. Session exists, is open, and token is valid
      const { error: qrError, session } = await validateSessionAndToken(
        sessionStore,
        config,
        sessionId,
        token
      );
      if (qrError) {
        return res.status(400).json({ error: qrError });
      }

      // 3b. Allowed employee name check (case-insensitive & space-insensitive when configured)
      let finalName = trimmedName;
      if (employeeStore) {
        const resolved = await employeeStore.resolveSubmittedName(trimmedName);
        if (!resolved.allowed) {
          return res.status(403).json({
            error:
              'Your name is not in the registered employee list. Please check spelling or contact admin.'
          });
        }
        finalName = resolved.canonicalName;
      }

      // 4. lat and lng are valid numbers in range
      if (!isValidCoords(lat, lng)) {
        return res.status(400).json({ error: 'Invalid location coordinates' });
      }

      // 5. Reported GPS accuracy is at most MAX_ACCURACY_METERS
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

      // 6. Distance to company location is at most session radius
      const distanceMeters = haversineDistanceMeters(lat, lng, session.lat, session.lng);
      if (distanceMeters > session.radius) {
        return res.status(403).json({
          error: `You are ${Math.round(distanceMeters)} m away; you must be within ${session.radius} m`
        });
      }

      // 7. Each punch type once per device per day (up to MAX_DAILY_ATTENDANCE_PER_DEVICE per day)
      const trimmedDeviceId = typeof deviceId === 'string' ? deviceId.trim() : '';
      if (!trimmedDeviceId || trimmedDeviceId.length > 100) {
        return res.status(400).json({ error: 'Valid deviceId is required' });
      }

      const todayDate = getTodayDateString(config.timezone);
      const cookieTypes = getDeviceDayCookieTypes(config.appSecret, req.cookies, todayDate);
      const expectedCookieType = getNextRequiredPunchType(cookieTypes);
      if (cookieTypes.includes(normalizedPunchType)) {
        return res.status(409).json({
          error: `${PUNCH_LABELS[normalizedPunchType]} attendance already marked today from this device`,
          expectedType: expectedCookieType
        });
      }
      if (cookieTypes.length >= config.maxDailyPerDevice) {
        return res.status(409).json({
          error: `Daily attendance limit (${config.maxDailyPerDevice}) reached for this device`,
          expectedType: null
        });
      }

      const result = await attendanceStore.appendAttendanceIfAllowed({
        name: finalName,
        punchType: normalizedPunchType,
        lat,
        lng,
        distanceMeters,
        accuracy,
        deviceId: trimmedDeviceId,
        cookieTypes,
        sessionId: session.id,
        maxDaily: config.maxDailyPerDevice
      });

      if (result.duplicateType) {
        return res.status(409).json({
          error: `${PUNCH_LABELS[normalizedPunchType]} attendance already marked today from this device`,
          expectedType: result.expectedType
        });
      }
      if (result.outOfSequence) {
        return res.status(400).json({
          error: `Please mark ${PUNCH_LABELS[result.expectedType]} next before ${PUNCH_LABELS[normalizedPunchType]}`,
          expectedType: result.expectedType
        });
      }
      if (result.duplicateName) {
        return res.status(409).json({
          error: `${PUNCH_LABELS[normalizedPunchType]} attendance already marked today for ${finalName}`,
          expectedType: result.expectedType
        });
      }
      if (result.outOfSequenceForName) {
        return res.status(400).json({
          error: `${finalName} must mark ${PUNCH_LABELS[result.expectedType]} next before ${PUNCH_LABELS[normalizedPunchType]}`,
          expectedType: result.expectedType
        });
      }
      if (result.limitReached) {
        return res.status(409).json({
          error: `Daily attendance limit (${config.maxDailyPerDevice}) reached for this device`,
          expectedType: null
        });
      }
      if (result.limitReachedForName) {
        return res.status(409).json({
          error: `Daily attendance limit (${config.maxDailyPerDevice}) reached for ${finalName}`,
          expectedType: null
        });
      }

      const nextCookieTypes = [...new Set([...cookieTypes, ...result.recordedTypes])];
      const deviceToken = issueDeviceDayToken(config.appSecret, result.row.date, nextCookieTypes);
      res.cookie(
        DEVICE_COOKIE_NAME,
        deviceToken,
        getCookieOptions(DEVICE_COOKIE_TTL_MS, Boolean(req.secure))
      );

      return res.status(201).json({
        ok: true,
        recordedTypes: result.recordedTypes,
        nextType: getNextRequiredPunchType(result.recordedTypes),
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

  // Admin: start session
  app.post('/api/admin/sessions', adminAuth, async (req, res, next) => {
    try {
      const body = req.body || {};
      const minutes = parseNumberField(body.minutes, config.sessionMinutes);
      const lat = parseNumberField(body.lat, config.companyLat);
      const lng = parseNumberField(body.lng, config.companyLng);
      const radius = parseNumberField(body.radius, config.radiusMeters);

      if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 1440) {
        return res.status(400).json({ error: 'Duration must be between 1 and 1440 minutes' });
      }
      if (!isValidCoords(lat, lng)) {
        return res.status(400).json({ error: 'Valid company latitude and longitude are required' });
      }
      if (!Number.isFinite(radius) || radius <= 0) {
        return res.status(400).json({ error: 'Allowed radius must be a positive number' });
      }

      const session = await sessionStore.startSession({ minutes, lat, lng, radius });
      return res.status(201).json({
        id: session.id,
        endsAt: session.endsAt
      });
    } catch (err) {
      if (err.statusCode) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      return next(err);
    }
  });

  // Admin: end session early
  app.post('/api/admin/sessions/:id/end', adminAuth, async (req, res, next) => {
    try {
      const session = await sessionStore.endSession(req.params.id);
      return res.json({
        ok: true,
        id: session.id,
        endedAt: session.endedEarlyAt
      });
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

  // Admin: holidays & monthly summary
  app.get('/api/admin/holidays', adminAuth, async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      if (!holidayStore) {
        return res.status(500).json({ error: 'Holiday store not configured' });
      }
      const today = getTodayDateString(config.timezone);
      const month =
        typeof req.query.month === 'string' && req.query.month.trim()
          ? req.query.month.trim()
          : today.slice(0, 7);
      if (!MONTH_PATTERN.test(month)) {
        return res.status(400).json({ error: 'Invalid month format, expected YYYY-MM' });
      }

      const { monthStr, daysInMonth } = getMonthRange(month);
      const [holidays, rows] = await Promise.all([
        holidayStore.listByMonth(monthStr),
        attendanceStore.getRows({ month: monthStr })
      ]);
      const summary = computeMonthlySummary({ monthStr, daysInMonth, rows, holidays });

      return res.json({
        month: monthStr,
        daysInMonth,
        holidays,
        holidayCount: summary.holidaysCount,
        allocatedWorkingDays: summary.allocatedWorkingDays,
        employees: summary.employees
      });
    } catch (err) {
      return next(err);
    }
  });

  app.post('/api/admin/holidays', adminAuth, async (req, res, next) => {
    try {
      if (!holidayStore) {
        return res.status(500).json({ error: 'Holiday store not configured' });
      }
      const { date, label } = req.body || {};
      const holiday = await holidayStore.addHoliday(date, label);
      return res.status(201).json({ ok: true, holiday });
    } catch (err) {
      if (err.statusCode) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      return next(err);
    }
  });

  app.post('/api/admin/holidays/sundays', adminAuth, async (req, res, next) => {
    try {
      if (!holidayStore) {
        return res.status(500).json({ error: 'Holiday store not configured' });
      }
      const today = getTodayDateString(config.timezone);
      const month =
        req.body && typeof req.body.month === 'string' && req.body.month.trim()
          ? req.body.month.trim()
          : today.slice(0, 7);
      if (!MONTH_PATTERN.test(month)) {
        return res.status(400).json({ error: 'Invalid month format, expected YYYY-MM' });
      }
      const holidays = await holidayStore.markSundays(month);
      return res.json({ ok: true, markedCount: holidays.length, holidays });
    } catch (err) {
      return next(err);
    }
  });

  app.delete('/api/admin/holidays/:date', adminAuth, async (req, res, next) => {
    try {
      if (!holidayStore) {
        return res.status(500).json({ error: 'Holiday store not configured' });
      }
      await holidayStore.removeHoliday(req.params.date);
      return res.json({ ok: true });
    } catch (err) {
      if (err.statusCode) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      return next(err);
    }
  });

  // Admin: allowed employee names (case- & space-insensitive allowlist)
  app.get('/api/admin/employees', adminAuth, async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      if (!employeeStore) {
        return res.status(500).json({ error: 'Employee store not configured' });
      }
      const employees = await employeeStore.listEmployees();
      return res.json({
        employees,
        allowlistActive: employees.length > 0
      });
    } catch (err) {
      return next(err);
    }
  });

  app.post('/api/admin/employees', adminAuth, async (req, res, next) => {
    try {
      if (!employeeStore) {
        return res.status(500).json({ error: 'Employee store not configured' });
      }
      const body = req.body || {};
      const input = body.names !== undefined ? body.names : body.name;
      const added = await employeeStore.addEmployees(input);
      const employees = await employeeStore.listEmployees();
      return res.status(201).json({
        ok: true,
        added,
        employees,
        allowlistActive: employees.length > 0
      });
    } catch (err) {
      if (err.statusCode) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      return next(err);
    }
  });

  app.delete('/api/admin/employees/:nameKey', adminAuth, async (req, res, next) => {
    try {
      if (!employeeStore) {
        return res.status(500).json({ error: 'Employee store not configured' });
      }
      const result = await employeeStore.removeEmployee(req.params.nameKey);
      return res.json({ ok: true, ...result });
    } catch (err) {
      if (err.statusCode) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      return next(err);
    }
  });

  // Admin: Excel export (supports ?date=YYYY-MM-DD, ?month=YYYY-MM, and ?type=...)
  app.get('/api/admin/export', adminAuth, async (req, res, next) => {
    try {
      const date = typeof req.query.date === 'string' ? req.query.date.trim() : '';
      const month = typeof req.query.month === 'string' ? req.query.month.trim() : '';
      const type = typeof req.query.type === 'string' ? req.query.type.trim() : '';
      if (date && !DATE_PATTERN.test(date)) {
        return res.status(400).json({ error: 'Invalid date format, expected YYYY-MM-DD' });
      }
      if (month && !MONTH_PATTERN.test(month)) {
        return res.status(400).json({ error: 'Invalid month format, expected YYYY-MM' });
      }
      if (type && !PUNCH_TYPES.includes(type)) {
        return res.status(400).json({ error: 'Invalid attendance type filter' });
      }

      let buffer;
      let filename;
      if (month && !date) {
        const holidays = holidayStore ? await holidayStore.listByMonth(month) : [];
        buffer = await attendanceStore.exportMonthlyBuffer({
          month,
          holidays,
          punchType: type || undefined
        });
        filename = type ? `attendance-${month}-${type}.xlsx` : `attendance-${month}.xlsx`;
      } else {
        buffer = await attendanceStore.exportBuffer({
          date: date || undefined,
          punchType: type || undefined
        });
        filename = type
          ? `attendance-${date || 'all'}-${type}.xlsx`
          : `attendance-${date || 'all'}.xlsx`;
      }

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
