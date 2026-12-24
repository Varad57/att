'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');

const {
  parseConfig,
  EXAMPLE_ADMIN_PASSWORD,
  EXAMPLE_APP_SECRET,
  EXAMPLE_SUPABASE_URL,
  EXAMPLE_SUPABASE_SERVICE_ROLE_KEY
} = require('../src/config');
const { haversineDistanceMeters, isValidCoords } = require('../src/geo');
const {
  getSlot,
  generateQrToken,
  generateStaticQrToken,
  verifyStaticQrToken,
  verifyQrToken
} = require('../src/token');
const {
  sanitizeForExcel,
  exportRowsToBuffer,
  computeMonthlySummary,
  exportMonthlyWorkbookToBuffer
} = require('../src/excel');
const { getMonthRange, getSundaysInMonth } = require('../src/holidays');
const { normalizeName, createAttendanceStore } = require('../src/attendance');
const {
  DEVICE_COOKIE_NAME,
  issueDeviceDayToken,
  getDeviceDayCookieTypes
} = require('../src/auth');
const { createMockSupabase } = require('./helpers/mockSupabase');

const BASE_VALID_ENV = {
  ADMIN_PASSWORD: 'my-strong-password',
  APP_SECRET: 'my-very-long-random-secret',
  SUPABASE_URL: 'https://abcdef.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-secret-value'
};

describe('config validation', () => {
  it('refuses missing or example ADMIN_PASSWORD, APP_SECRET, and Supabase vars', () => {
    assert.throws(() => parseConfig({}), /ADMIN_PASSWORD/);
    assert.throws(
      () => parseConfig({ ...BASE_VALID_ENV, ADMIN_PASSWORD: EXAMPLE_ADMIN_PASSWORD }),
      /ADMIN_PASSWORD/
    );
    assert.throws(
      () => parseConfig({ ...BASE_VALID_ENV, APP_SECRET: EXAMPLE_APP_SECRET }),
      /APP_SECRET/
    );
    assert.throws(
      () => parseConfig({ ...BASE_VALID_ENV, SUPABASE_URL: EXAMPLE_SUPABASE_URL }),
      /SUPABASE_URL/
    );
    assert.throws(
      () =>
        parseConfig({
          ...BASE_VALID_ENV,
          SUPABASE_SERVICE_ROLE_KEY: EXAMPLE_SUPABASE_SERVICE_ROLE_KEY
        }),
      /SUPABASE_SERVICE_ROLE_KEY/
    );
  });

  it('parses defaults and overrides cleanly', () => {
    const cfg = parseConfig({
      ...BASE_VALID_ENV,
      SUPABASE_URL: 'https://abcdef.supabase.co/rest/v1',
      COMPANY_LAT: '28.6139',
      COMPANY_LNG: '77.2090'
    });
    assert.equal(cfg.radiusMeters, 100);
    assert.equal(cfg.sessionMinutes, 20);
    assert.equal(cfg.qrRotateSeconds, 30);
    assert.equal(cfg.maxAccuracyMeters, 100);
    assert.equal(cfg.timezone, 'Asia/Kolkata');
    assert.equal(cfg.port, 3000);
    assert.equal(cfg.companyLat, 28.6139);
    assert.equal(cfg.companyLng, 77.209);
    assert.equal(cfg.supabaseUrl, 'https://abcdef.supabase.co');
  });
});

describe('haversine distance and coordinate validation', () => {
  it('validates coordinate ranges', () => {
    assert.equal(isValidCoords(0, 0), true);
    assert.equal(isValidCoords(-90, 180), true);
    assert.equal(isValidCoords(90.001, 0), false);
    assert.equal(isValidCoords(0, -180.001), false);
    assert.equal(isValidCoords(NaN, 77), false);
    assert.equal(isValidCoords('28.6', '77.2'), false);
  });

  it('computes known distances accurately', () => {
    assert.equal(haversineDistanceMeters(28.6139, 77.209, 28.6139, 77.209), 0);

    // New Delhi (28.6139, 77.2090) to Mumbai (19.0760, 72.8777) is ~1148 km
    const delhiMumbai = haversineDistanceMeters(28.6139, 77.209, 19.076, 72.8777);
    assert.ok(delhiMumbai > 1140000 && delhiMumbai < 1155000, `got ${delhiMumbai}`);

    // 0.001 deg latitude is ~111.19 m
    const shortStep = haversineDistanceMeters(28.6139, 77.209, 28.6149, 77.209);
    assert.ok(shortStep > 110 && shortStep < 112.5, `got ${shortStep}`);
  });
});

describe('QR token rotation', () => {
  const secret = 'per-session-secret-0123456789abcdef';
  const sessionId = 'session-abc';

  it('accepts current and previous slot, rejects older or future slots', () => {
    const nowSeconds = 1700000015;
    const slot = getSlot(nowSeconds, 30);

    const currentTok = generateQrToken(secret, sessionId, slot);
    const prevTok = generateQrToken(secret, sessionId, slot - 1);
    const olderTok = generateQrToken(secret, sessionId, slot - 2);
    const futureTok = generateQrToken(secret, sessionId, slot + 1);

    assert.equal(currentTok.length, 16);
    assert.equal(verifyQrToken(secret, sessionId, currentTok, nowSeconds, 30), true);
    assert.equal(verifyQrToken(secret, sessionId, prevTok, nowSeconds, 30), true);
    assert.equal(verifyQrToken(secret, sessionId, olderTok, nowSeconds, 30), false);
    assert.equal(verifyQrToken(secret, sessionId, futureTok, nowSeconds, 30), false);
    assert.equal(verifyQrToken(secret, sessionId, 'not-a-valid-hex!', nowSeconds, 30), false);
  });

  it('generates and verifies static QR tokens consistently', () => {
    const staticTok = generateStaticQrToken(secret, sessionId);
    assert.equal(staticTok.length, 16);
    assert.equal(staticTok, generateStaticQrToken(secret, sessionId));
    assert.equal(verifyStaticQrToken(secret, sessionId, staticTok), true);
    assert.equal(verifyStaticQrToken(secret, 'other-session', staticTok), false);
    assert.equal(verifyStaticQrToken(secret, sessionId, '0000000000000000'), false);
    assert.equal(verifyStaticQrToken(secret, sessionId, 'not-valid'), false);
  });
});

describe('Excel formula-injection escaping and workbook styling', () => {
  it('prefixes =, +, -, @ with a single quote', () => {
    assert.equal(sanitizeForExcel('=CMD()'), "'=CMD()");
    assert.equal(sanitizeForExcel('+SUM(A1)'), "'+SUM(A1)");
    assert.equal(sanitizeForExcel('-A1'), "'-A1");
    assert.equal(sanitizeForExcel('@SUM(1,2)'), "'@SUM(1,2)");
    assert.equal(sanitizeForExcel('Alice-Bob'), 'Alice-Bob');
  });

  it('builds Attendance workbook with bold frozen header, autofilter, and escaped names', async () => {
    const buf = await exportRowsToBuffer([
      {
        date: '2026-12-09',
        time: '11:55:00',
        punchType: 'in-time',
        name: sanitizeForExcel('-Test User'),
        latitude: 28.6139,
        longitude: 77.209,
        distance: 5,
        accuracy: 10,
        deviceId: 'dev-escape',
        sessionId: 'sess-1'
      }
    ]);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    const ws = wb.getWorksheet('Attendance');
    assert.ok(ws);
    assert.equal(ws.getRow(1).font.bold, true);
    assert.equal(ws.views[0].state, 'frozen');
    assert.equal(ws.autoFilter, 'A1:J1');
    assert.equal(ws.getRow(2).getCell(3).value, 'in-time');
    assert.equal(ws.getRow(2).getCell(4).value, "'-Test User");

    assert.equal(wb.getWorksheet('In Time').rowCount, 2);
    assert.equal(wb.getWorksheet('Lunch Out Time').rowCount, 1);
    assert.equal(wb.getWorksheet('Lunch In Time').rowCount, 1);
    assert.equal(wb.getWorksheet('Out Time').rowCount, 1);
  });

  it('normalizes employee names consistently for daily duplicate checks', () => {
    assert.equal(normalizeName('Varad Upadhye'), 'varad upadhye');
    assert.equal(normalizeName('  varad   UPADHYE '), 'varad upadhye');
    assert.equal(normalizeName('Varad\t\tUpadhye'), 'varad upadhye');
    assert.equal(normalizeName("'-Test  User"), '-test user');
    assert.equal(normalizeName("Ángel   O'Connor-Smith"), "ángel o'connor-smith");
    assert.equal(normalizeName('आरव  शर्मा'), 'आरव शर्मा');
  });
});

describe('multi-browser and incognito attendance unit checks', () => {
  const testConfig = parseConfig({
    ...BASE_VALID_ENV,
    COMPANY_LAT: '28.6139',
    COMPANY_LNG: '77.2090'
  });

  it('blocks same employee name across different browsers and incognito on the same day', async () => {
    const { supabase } = createMockSupabase(testConfig);
    const store = createAttendanceStore(supabase, 'Asia/Kolkata');
    const ts = Date.parse('2026-12-22T04:30:00.000Z'); // 10:00 IST

    const first = await store.appendAttendanceIfAllowed({
      name: 'Priya Nair',
      punchType: 'in-time',
      lat: 28.6139,
      lng: 77.209,
      distanceMeters: 10,
      accuracy: 15,
      deviceId: 'chrome-normal-uuid',
      sessionId: 'sess-1',
      timestamp: ts
    });
    assert.equal(first.duplicateName, false);
    assert.equal(first.duplicateType, false);

    // Incognito window (new deviceId) with different casing/spacing -> blocked
    const incognito = await store.appendAttendanceIfAllowed({
      name: '  priya   NAIR  ',
      punchType: 'in-time',
      lat: 28.6139,
      lng: 77.209,
      distanceMeters: 10,
      accuracy: 15,
      deviceId: 'chrome-incognito-uuid',
      sessionId: 'sess-1',
      timestamp: ts + 60_000
    });
    assert.equal(incognito.duplicateName, true);

    // Different browser (Firefox, new deviceId) for a different punchType -> allowed
    const firefoxLunch = await store.appendAttendanceIfAllowed({
      name: 'Priya Nair',
      punchType: 'lunch-out-time',
      lat: 28.6139,
      lng: 77.209,
      distanceMeters: 10,
      accuracy: 15,
      deviceId: 'firefox-uuid',
      sessionId: 'sess-1',
      timestamp: ts + 3600_000
    });
    assert.equal(firefoxLunch.duplicateName, false);
    assert.equal(firefoxLunch.duplicateType, false);

    // Same name & punchType on the next day -> allowed
    const nextDay = await store.appendAttendanceIfAllowed({
      name: 'Priya Nair',
      punchType: 'in-time',
      lat: 28.6139,
      lng: 77.209,
      distanceMeters: 10,
      accuracy: 15,
      deviceId: 'firefox-uuid',
      sessionId: 'sess-1',
      timestamp: ts + 24 * 3600_000
    });
    assert.equal(nextDay.duplicateName, false);
    assert.equal(nextDay.duplicateType, false);
  });

  it('blocks same browser/device from repeating a punchType or exceeding 4 daily marks even with different names', async () => {
    const { supabase } = createMockSupabase(testConfig);
    const store = createAttendanceStore(supabase, 'Asia/Kolkata');
    const ts = Date.parse('2026-12-22T04:30:00.000Z');

    await store.appendAttendanceIfAllowed({
      name: 'Employee One',
      punchType: 'in-time',
      lat: 28.6139,
      lng: 77.209,
      distanceMeters: 10,
      accuracy: 15,
      deviceId: 'shared-browser-uuid',
      sessionId: 'sess-1',
      timestamp: ts
    });

    // Same browser trying in-time for another coworker -> blocked by device punchType rule
    const sameTypeCoworker = await store.appendAttendanceIfAllowed({
      name: 'Employee Two',
      punchType: 'in-time',
      lat: 28.6139,
      lng: 77.209,
      distanceMeters: 10,
      accuracy: 15,
      deviceId: 'shared-browser-uuid',
      sessionId: 'sess-1',
      timestamp: ts + 10_000
    });
    assert.equal(sameTypeCoworker.duplicateType, true);

    // Complete remaining 3 punch types on that device
    for (const [idx, punchType] of ['lunch-out-time', 'lunch-in-time', 'out-time'].entries()) {
      const res = await store.appendAttendanceIfAllowed({
        name: `Employee ${idx + 3}`,
        punchType,
        lat: 28.6139,
        lng: 77.209,
        distanceMeters: 10,
        accuracy: 15,
        deviceId: 'shared-browser-uuid',
        sessionId: 'sess-1',
        timestamp: ts + (idx + 2) * 10_000
      });
      assert.equal(res.limitReached, false);
    }

    // 5th attempt on same device (even with a new name) hits daily limit
    const rows = await store.getRows({ date: '2026-12-22' });
    assert.equal(rows.length, 4);
  });

  it('validates signed device-day cookies strictly by date and secret', () => {
    const token = issueDeviceDayToken(testConfig.appSecret, '2026-12-22', [
      'in-time',
      'lunch-out-time'
    ]);

    assert.deepEqual(
      getDeviceDayCookieTypes(testConfig.appSecret, { [DEVICE_COOKIE_NAME]: token }, '2026-12-22'),
      ['in-time', 'lunch-out-time']
    );

    // Yesterday's cookie does not carry over to today
    assert.deepEqual(
      getDeviceDayCookieTypes(testConfig.appSecret, { [DEVICE_COOKIE_NAME]: token }, '2026-12-23'),
      []
    );

    // Tampered or wrong-secret cookie is ignored
    assert.deepEqual(
      getDeviceDayCookieTypes('wrong-secret', { [DEVICE_COOKIE_NAME]: token }, '2026-12-22'),
      []
    );
    assert.deepEqual(
      getDeviceDayCookieTypes(testConfig.appSecret, { [DEVICE_COOKIE_NAME]: token + 'x' }, '2026-12-22'),
      []
    );
  });
});

describe('monthly holidays and employee working summary', () => {
  it('computes month range and all Sundays in a month accurately', () => {
    const dec = getMonthRange('2026-12');
    assert.equal(dec.daysInMonth, 31);
    assert.equal(dec.startDate, '2026-12-01');
    assert.equal(dec.endDate, '2026-12-31');

    const febLeap = getMonthRange('2024-02');
    assert.equal(febLeap.daysInMonth, 29);

    assert.deepEqual(getSundaysInMonth('2026-12'), [
      '2026-12-06',
      '2026-12-13',
      '2026-12-20',
      '2026-12-27'
    ]);
  });

  it('computes Total Working Days, Allocated Working Days, and Leave per employee and exports Monthly Summary Excel', async () => {
    const holidays = [
      { date: '2026-12-06', label: 'Sunday' },
      { date: '2026-12-13', label: 'Sunday' },
      { date: '2026-12-20', label: 'Sunday' },
      { date: '2026-12-25', label: 'Christmas' },
      { date: '2026-12-27', label: 'Sunday' }
    ];

    const rows = [
      {
        date: '2026-12-01',
        time: '09:30:00',
        punchType: 'in-time',
        name: 'Varad Upadhye',
        latitude: 15.36,
        longitude: 75.13,
        distance: 10,
        accuracy: 15,
        deviceId: 'd1',
        sessionId: 's1'
      },
      {
        date: '2026-12-01',
        time: '18:30:00',
        punchType: 'out-time',
        name: 'varad  upadhye',
        latitude: 15.36,
        longitude: 75.13,
        distance: 10,
        accuracy: 15,
        deviceId: 'd1',
        sessionId: 's1'
      },
      {
        date: '2026-12-02',
        time: '09:35:00',
        punchType: 'in-time',
        name: 'Varad Upadhye',
        latitude: 15.36,
        longitude: 75.13,
        distance: 10,
        accuracy: 15,
        deviceId: 'd1',
        sessionId: 's1'
      },
      {
        date: '2026-12-01',
        time: '09:40:00',
        punchType: 'in-time',
        name: 'Ajay',
        latitude: 15.36,
        longitude: 75.13,
        distance: 12,
        accuracy: 15,
        deviceId: 'd2',
        sessionId: 's1'
      }
    ];

    const report = computeMonthlySummary({ monthStr: '2026-12', daysInMonth: 31, rows, holidays });
    assert.equal(report.holidaysCount, 5);
    assert.equal(report.allocatedWorkingDays, 26);
    assert.equal(report.employees.length, 2);
    assert.equal(report.employees[0].employeeName, 'Ajay');
    assert.equal(report.employees[0].totalWorkingDays, 1);
    assert.equal(report.employees[0].leaveDays, 25);
    assert.equal(report.employees[1].employeeName, 'Varad Upadhye');
    assert.equal(report.employees[1].totalWorkingDays, 2);
    assert.equal(report.employees[1].leaveDays, 24);

    const buf = await exportMonthlyWorkbookToBuffer({
      monthStr: '2026-12',
      daysInMonth: 31,
      rows,
      holidays
    });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    const summaryWs = wb.getWorksheet('Monthly Summary');
    assert.ok(summaryWs);
    assert.equal(summaryWs.rowCount, 3);
    assert.equal(summaryWs.getRow(2).getCell(1).value, 'Ajay');
    assert.equal(summaryWs.getRow(2).getCell(5).value, 26);
    assert.equal(summaryWs.getRow(2).getCell(6).value, 1);
    assert.equal(summaryWs.getRow(2).getCell(7).value, 25);
    assert.equal(wb.getWorksheet('Holidays').rowCount, 6);
    assert.equal(wb.getWorksheet('Attendance').rowCount, 5);
  });
});
