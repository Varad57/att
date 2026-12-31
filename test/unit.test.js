'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');

const {
  parseConfig,
  EXAMPLE_ADMIN_PASSWORD,
  EXAMPLE_APP_SECRET,
  EXAMPLE_DB_USER,
  EXAMPLE_DB_PASSWORD,
  EXAMPLE_DB_NAME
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
  formatDurationHm,
  formatSignedDurationHm,
  exportRowsToBuffer,
  computeMonthlySummary,
  exportMonthlyWorkbookToBuffer
} = require('../src/excel');
const { getMonthRange, getSundaysInMonth } = require('../src/holidays');
const { createEmployeeStore } = require('../src/employees');
const { createSettingsStore } = require('../src/settings');
const { createAuditStore } = require('../src/audit');
const {
  PUNCH_SEQUENCE,
  HALF_DAY_SEQUENCE,
  getNextRequiredPunchType,
  normalizeName,
  createAttendanceStore
} = require('../src/attendance');
const {
  DEVICE_COOKIE_NAME,
  hashPassword,
  verifyPasswordHash,
  issueDeviceDayToken,
  getDeviceDayCookieTypes
} = require('../src/auth');
const { ensureSchema } = require('../src/db');
const { createMockMysql } = require('./helpers/mockMysql');

const BASE_VALID_ENV = {
  ADMIN_PASSWORD: 'my-strong-password',
  APP_SECRET: 'my-very-long-random-secret',
  DB_USER: 'attendance_user',
  DB_PASSWORD: 'db-secret-password',
  DB_NAME: 'attendance_db'
};

describe('config validation', () => {
  it('refuses missing or example ADMIN_PASSWORD, APP_SECRET, and MySQL DB vars', () => {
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
      () => parseConfig({ ...BASE_VALID_ENV, DB_USER: EXAMPLE_DB_USER }),
      /DB_USER/
    );
    assert.throws(
      () => parseConfig({ ...BASE_VALID_ENV, DB_PASSWORD: EXAMPLE_DB_PASSWORD }),
      /DB_PASSWORD/
    );
    assert.throws(
      () => parseConfig({ ...BASE_VALID_ENV, DB_NAME: EXAMPLE_DB_NAME }),
      /DB_NAME/
    );
    assert.throws(
      () => parseConfig({ ...BASE_VALID_ENV, DATABASE_URL: 'postgres://user:pass@host/db' }),
      /mysql:\/\//
    );
  });

  it('parses defaults, overrides, and DATABASE_URL cleanly', () => {
    const cfg = parseConfig({
      ...BASE_VALID_ENV,
      COMPANY_LAT: '28.6139',
      COMPANY_LNG: '77.2090',
      COMPANY_NAME: 'Acme Corp'
    });
    assert.equal(cfg.radiusMeters, 100);
    assert.equal(cfg.sessionMinutes, 20);
    assert.equal(cfg.qrRotateSeconds, 30);
    assert.equal(cfg.maxAccuracyMeters, 100);
    assert.equal(cfg.timezone, 'Asia/Kolkata');
    assert.equal(cfg.port, 3000);
    assert.equal(cfg.companyName, 'Acme Corp');
    assert.equal(cfg.companyLat, 28.6139);
    assert.equal(cfg.companyLng, 77.209);
    assert.equal(cfg.db.host, '127.0.0.1');
    assert.equal(cfg.db.port, 3306);
    assert.equal(cfg.db.user, 'attendance_user');
    assert.equal(cfg.db.database, 'attendance_db');

    const urlCfg = parseConfig({
      ADMIN_PASSWORD: 'my-strong-password',
      APP_SECRET: 'my-very-long-random-secret',
      DATABASE_URL: 'mysql://cpanel_user:pass%40123@db.example.com:3307/client_a'
    });
    assert.equal(urlCfg.db.host, 'db.example.com');
    assert.equal(urlCfg.db.port, 3307);
    assert.equal(urlCfg.db.user, 'cpanel_user');
    assert.equal(urlCfg.db.password, 'pass@123');
    assert.equal(urlCfg.db.database, 'client_a');

    // cPanel Passenger socket path PORT is accepted alongside numeric ports
    const passengerCfg = parseConfig({ ...BASE_VALID_ENV, PORT: '/tmp/passenger.sock' });
    assert.equal(passengerCfg.port, '/tmp/passenger.sock');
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

  it('normalizes employee names consistently ignoring case and spaces', () => {
    assert.equal(normalizeName('Varad Upadhye'), 'varadupadhye');
    assert.equal(normalizeName('  varad   UPADHYE '), 'varadupadhye');
    assert.equal(normalizeName('VaradUpadhye'), 'varadupadhye');
    assert.equal(normalizeName('Varad\t\tUpadhye'), 'varadupadhye');
    assert.equal(normalizeName("'-Test  User"), '-testuser');
    assert.equal(normalizeName("Ángel   O'Connor-Smith"), "ángelo'connor-smith");
    assert.equal(normalizeName('आरव  शर्मा'), 'आरवशर्मा');
  });
});

describe('multi-browser and incognito attendance unit checks', () => {
  const testConfig = parseConfig({
    ...BASE_VALID_ENV,
    COMPANY_LAT: '28.6139',
    COMPANY_LNG: '77.2090'
  });

  it('blocks same employee name across different browsers and incognito on the same day', async () => {
    const { db } = createMockMysql();
    const store = createAttendanceStore(db, 'Asia/Kolkata');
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
    const { db } = createMockMysql();
    const store = createAttendanceStore(db, 'Asia/Kolkata');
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

    // Complete remaining 3 punch types in sequence on that device
    for (const [idx, punchType] of ['lunch-out-time', 'lunch-in-time', 'out-time'].entries()) {
      const res = await store.appendAttendanceIfAllowed({
        name: 'Employee One',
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

    // 5th attempt on same device (even with a new name) is blocked
    const fifthAttempt = await store.appendAttendanceIfAllowed({
      name: 'Employee Five',
      punchType: 'in-time',
      lat: 28.6139,
      lng: 77.209,
      distanceMeters: 10,
      accuracy: 15,
      deviceId: 'shared-browser-uuid',
      sessionId: 'sess-1',
      timestamp: ts + 60_000
    });
    assert.equal(fifthAttempt.duplicateType, true);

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
      // Varad Upadhye:
      // 2026-12-01: in 10:15 (15m late), lunch-out 13:00, lunch-in 13:30 (30m break), out 19:15
      // Pure worked (default lunchMinWindowMinutes = 0) = (13:00 - 10:15 = 165m) + (19:15 - 13:30 = 345m) = 510m (8h 30m) -> Full Day (1), extra/less = +30
      {
        date: '2026-12-01',
        time: '10:15:00',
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
        time: '13:00:00',
        punchType: 'lunch-out-time',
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
        time: '13:30:00',
        punchType: 'lunch-in-time',
        name: 'varad upadhye',
        latitude: 15.36,
        longitude: 75.13,
        distance: 10,
        accuracy: 15,
        deviceId: 'd1',
        sessionId: 's1'
      },
      {
        date: '2026-12-01',
        time: '19:15:00',
        punchType: 'out-time',
        name: 'varad  upadhye',
        latitude: 15.36,
        longitude: 75.13,
        distance: 10,
        accuracy: 15,
        deviceId: 'd1',
        sessionId: 's1'
      },
      // 2026-12-02: in 09:50 (0m late), out 14:20 (no lunch) -> 270m (4h 30m, Half Day benchmark 240m) -> Half Day (0.5), extra/less = +30
      {
        date: '2026-12-02',
        time: '09:50:00',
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
        date: '2026-12-02',
        time: '14:20:00',
        punchType: 'out-time',
        name: 'Varad Upadhye',
        latitude: 15.36,
        longitude: 75.13,
        distance: 10,
        accuracy: 15,
        deviceId: 'd1',
        sessionId: 's1'
      },
      // Ajay: 2026-12-01 in 10:00, lunch-out 13:00, lunch-in 14:15 (75m lunch -> uses 14:15), out 19:30
      // worked = (13:00-10:00 = 180) + (19:30-14:15 = 315) = 495m (8.25h) -> Full Day (1), extra/less = +15
      {
        date: '2026-12-01',
        time: '10:00:00',
        punchType: 'in-time',
        name: 'Ajay',
        latitude: 15.36,
        longitude: 75.13,
        distance: 12,
        accuracy: 15,
        deviceId: 'd2',
        sessionId: 's1'
      },
      {
        date: '2026-12-01',
        time: '13:00:00',
        punchType: 'lunch-out-time',
        name: 'Ajay',
        latitude: 15.36,
        longitude: 75.13,
        distance: 12,
        accuracy: 15,
        deviceId: 'd2',
        sessionId: 's1'
      },
      {
        date: '2026-12-01',
        time: '14:15:00',
        punchType: 'lunch-in-time',
        name: 'Ajay',
        latitude: 15.36,
        longitude: 75.13,
        distance: 12,
        accuracy: 15,
        deviceId: 'd2',
        sessionId: 's1'
      },
      {
        date: '2026-12-01',
        time: '19:30:00',
        punchType: 'out-time',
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
    assert.equal(report.employees[0].fullDays, 1);
    assert.equal(report.employees[0].halfDays, 0);
    assert.equal(report.employees[0].totalWorkingDays, 1);
    assert.equal(report.employees[0].leaveDays, 25);
    assert.equal(report.employees[0].lateCount, 1); // 15m lunch late (14:15 > 13:00 + 60m)
    assert.equal(report.employees[0].totalLateMinutes, 15);
    assert.equal(report.employees[0].totalExtraLessMinutes, 15);
    assert.equal(report.employees[0].totalExtraLessFormatted, '+0h 15m (+15m)');

    assert.equal(report.employees[1].employeeName, 'Varad Upadhye');
    assert.equal(report.employees[1].fullDays, 1);
    assert.equal(report.employees[1].halfDays, 1);
    assert.equal(report.employees[1].totalWorkingDays, 1.5);
    assert.equal(report.employees[1].leaveDays, 24.5);
    assert.equal(report.employees[1].lateCount, 1);
    assert.equal(report.employees[1].totalLateMinutes, 15);
    assert.equal(report.employees[1].totalExtraLessMinutes, 30);
    assert.equal(report.employees[1].totalExtraLessFormatted, '+0h 30m (+30m)');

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
    assert.equal(summaryWs.getRow(2).getCell(8).value, 1);
    assert.equal(summaryWs.getRow(2).getCell(11).value, 1);
    assert.equal(summaryWs.getRow(2).getCell(12).value, 15);
    assert.equal(summaryWs.getRow(2).getCell(13).value, '+0h 15m (+15m)');
    assert.equal(summaryWs.getRow(3).getCell(1).value, 'Varad Upadhye');
    assert.equal(summaryWs.getRow(3).getCell(8).value, 1.5);
    assert.equal(summaryWs.getRow(3).getCell(11).value, 1);
    assert.equal(summaryWs.getRow(3).getCell(12).value, 15);
    assert.equal(summaryWs.getRow(3).getCell(13).value, '+0h 30m (+30m)');

    const salaryWs = wb.getWorksheet('Salary Sheet');
    assert.ok(salaryWs);
    assert.equal(salaryWs.rowCount, 3);

    const dailyWs = wb.getWorksheet('Daily Log');
    assert.ok(dailyWs);
    assert.equal(dailyWs.rowCount, 4); // header + 3 daily rows
    // Row 2: 2026-12-01 Ajay (15m lunch late vs 60m window)
    assert.equal(dailyWs.getRow(2).getCell(2).value, 'Ajay');
    assert.equal(dailyWs.getRow(2).getCell(3).value, '10:00:00');
    assert.equal(dailyWs.getRow(2).getCell(4).value, '13:00:00');
    assert.equal(dailyWs.getRow(2).getCell(5).value, '14:15:00');
    assert.equal(dailyWs.getRow(2).getCell(6).value, '19:30:00');
    assert.equal(dailyWs.getRow(2).getCell(7).value, 15); // lunch late
    assert.equal(dailyWs.getRow(2).getCell(8).value, '8h 15m'); // worked formatted
    assert.equal(dailyWs.getRow(2).getCell(9).value, '+0h 15m (+15m)'); // extra/less formatted
    assert.equal(dailyWs.getRow(2).getCell(10).value, 'Full Day');
    assert.equal(dailyWs.getRow(2).getCell(11).value, 1);

    // Row 3: 2026-12-01 Varad Upadhye (13:30 clamped to 14:00 under 60m lunch window -> 8h 00m)
    assert.equal(dailyWs.getRow(3).getCell(7).value, 15); // morning late min
    assert.equal(dailyWs.getRow(3).getCell(8).value, '8h 00m');
    assert.equal(dailyWs.getRow(3).getCell(9).value, '0h 00m (0m)');

    // Row 4: 2026-12-02 Varad Upadhye (4h 30m half day vs 240m benchmark)
    assert.equal(dailyWs.getRow(4).getCell(8).value, '4h 30m');
    assert.equal(dailyWs.getRow(4).getCell(9).value, '+0h 30m (+30m)');
    assert.equal(dailyWs.getRow(4).getCell(10).value, 'Half Day');
    assert.equal(dailyWs.getRow(4).getCell(11).value, 0.5);

    assert.equal(wb.getWorksheet('Holidays').rowCount, 6);
    assert.equal(wb.getWorksheet('Attendance').rowCount, 11);

    // Verify zero-punch registered employee + optional 0m lunch window + salary math
    const zeroWindowReport = computeMonthlySummary({
      monthStr: '2026-12',
      daysInMonth: 31,
      rows,
      holidays,
      rules: { lunchMinWindowMinutes: 0 },
      registeredEmployees: [
        { displayName: 'Ajay', nameKey: 'ajay', monthlySalary: 20800 },
        { displayName: 'Zero Punch Worker', nameKey: 'zeropunchworker', monthlySalary: 20800 }
      ],
      previousCarryMap: { ajay: 60 }
    });
    assert.equal(zeroWindowReport.employees[0].hourlyRate, 100); // 20800 / (26 * 8) = 100
    assert.equal(zeroWindowReport.employees[0].netExtraLessMinutes, 75); // 60 carry + 15
    assert.equal(zeroWindowReport.employees[0].salaryDeduction, 0);
    assert.equal(zeroWindowReport.employees[0].carryNextMinutes, 75);
    assert.equal(zeroWindowReport.employees[1].totalExtraLessMinutes, 60); // 30 on Dec 1 + 30 on Dec 2
    assert.equal(zeroWindowReport.employees[2].employeeName, 'Zero Punch Worker');
    assert.equal(zeroWindowReport.employees[2].totalWorkingDays, 0);
    assert.equal(zeroWindowReport.employees[2].leaveDays, 26);
    assert.equal(zeroWindowReport.employees[2].lateCount, 0);
    assert.equal(zeroWindowReport.employees[2].totalLateMinutes, 0);
    assert.equal(zeroWindowReport.employees[2].totalExtraLessFormatted, '0h 00m (0m)');
    assert.equal(zeroWindowReport.employees[2].netPayableSalary, 0);
    assert.equal(formatDurationHm(495), '8h 15m');
    assert.equal(formatSignedDurationHm(0), '0h 00m (0m)');
    assert.equal(formatSignedDurationHm(-20), '-0h 20m (-20m)');

    // Afternoon Half Day (In Time at or after 14:00) must NOT count morning late minutes
    const afternoonSummary = computeMonthlySummary({
      monthStr: '2026-12',
      daysInMonth: 31,
      holidays: [],
      rows: [
        { date: '2026-12-03', time: '14:00:00', punchType: 'in-time', name: 'Afternoon Worker', latitude: 0, longitude: 0, distance: 1, accuracy: 1, deviceId: 'd9', sessionId: 's1' },
        { date: '2026-12-03', time: '18:30:00', punchType: 'out-time', name: 'Afternoon Worker', latitude: 0, longitude: 0, distance: 1, accuracy: 1, deviceId: 'd9', sessionId: 's1' },
        { date: '2026-12-04', time: '13:59:00', punchType: 'in-time', name: 'Before Two Worker', latitude: 0, longitude: 0, distance: 1, accuracy: 1, deviceId: 'd10', sessionId: 's1' },
        { date: '2026-12-04', time: '18:29:00', punchType: 'out-time', name: 'Before Two Worker', latitude: 0, longitude: 0, distance: 1, accuracy: 1, deviceId: 'd10', sessionId: 's1' }
      ]
    });
    const byAfternoon = new Map(afternoonSummary.employees.map((e) => [e.employeeName, e]));
    assert.equal(byAfternoon.get('Afternoon Worker').halfDays, 1);
    assert.equal(byAfternoon.get('Afternoon Worker').lateCount, 0);
    assert.equal(byAfternoon.get('Afternoon Worker').totalLateMinutes, 0);
    assert.equal(byAfternoon.get('Afternoon Worker').totalExtraLessMinutes, 30);
    assert.equal(byAfternoon.get('Before Two Worker').lateCount, 1);
    assert.equal(byAfternoon.get('Before Two Worker').totalLateMinutes, 239);
  });

  it('computes strict sequential punch order for Full Day and Half Day modes', () => {
    assert.deepEqual(PUNCH_SEQUENCE, [
      'in-time',
      'lunch-out-time',
      'lunch-in-time',
      'out-time'
    ]);
    assert.deepEqual(HALF_DAY_SEQUENCE, ['in-time', 'out-time']);
    assert.equal(getNextRequiredPunchType([]), 'in-time');
    assert.equal(getNextRequiredPunchType(['in-time']), 'lunch-out-time');
    assert.equal(getNextRequiredPunchType(['in-time', 'lunch-out-time']), 'lunch-in-time');
    assert.equal(
      getNextRequiredPunchType(['in-time', 'lunch-out-time', 'lunch-in-time']),
      'out-time'
    );
    assert.equal(getNextRequiredPunchType(PUNCH_SEQUENCE), null);

    // Half Day mode allows In -> Out directly, and completes day after Out Time
    assert.equal(getNextRequiredPunchType([], 'half'), 'in-time');
    assert.equal(getNextRequiredPunchType(['in-time'], 'half'), 'out-time');
    assert.equal(getNextRequiredPunchType(['in-time', 'out-time'], 'half'), null);
    assert.equal(getNextRequiredPunchType(['in-time', 'out-time'], 'full'), null);
    // Once a lunch punch is marked, Half Day cannot skip remaining lunch sequence
    assert.equal(
      getNextRequiredPunchType(['in-time', 'lunch-out-time'], 'half'),
      'lunch-in-time'
    );
  });

  it('counts 4 to 5 hours as half day and rejects hours outside 4-5h and <8h', () => {
    const holidays = [];
    const rows = [
      // 4.0h -> Half Day (0.5)
      { date: '2026-12-01', time: '10:00:00', punchType: 'in-time', name: 'Exact Four', latitude: 0, longitude: 0, distance: 1, accuracy: 1, deviceId: 'd1', sessionId: 's1' },
      { date: '2026-12-01', time: '14:00:00', punchType: 'out-time', name: 'Exact Four', latitude: 0, longitude: 0, distance: 1, accuracy: 1, deviceId: 'd1', sessionId: 's1' },
      // 5.0h -> Half Day (0.5)
      { date: '2026-12-01', time: '10:00:00', punchType: 'in-time', name: 'Exact Five', latitude: 0, longitude: 0, distance: 1, accuracy: 1, deviceId: 'd2', sessionId: 's1' },
      { date: '2026-12-01', time: '15:00:00', punchType: 'out-time', name: 'Exact Five', latitude: 0, longitude: 0, distance: 1, accuracy: 1, deviceId: 'd2', sessionId: 's1' },
      // 6.0h -> Incomplete (0), since half day is 4 to 5 hours and full day is >= 7.5 hours
      { date: '2026-12-01', time: '10:00:00', punchType: 'in-time', name: 'Six Hours', latitude: 0, longitude: 0, distance: 1, accuracy: 1, deviceId: 'd3', sessionId: 's1' },
      { date: '2026-12-01', time: '16:00:00', punchType: 'out-time', name: 'Six Hours', latitude: 0, longitude: 0, distance: 1, accuracy: 1, deviceId: 'd3', sessionId: 's1' },
      // 7.25h -> Incomplete (0), below 7h 30m full day threshold
      { date: '2026-12-01', time: '10:00:00', punchType: 'in-time', name: 'Seven Fifteen', latitude: 0, longitude: 0, distance: 1, accuracy: 1, deviceId: 'd5', sessionId: 's1' },
      { date: '2026-12-01', time: '17:15:00', punchType: 'out-time', name: 'Seven Fifteen', latitude: 0, longitude: 0, distance: 1, accuracy: 1, deviceId: 'd5', sessionId: 's1' },
      // 7.5h (7h 30m) -> Full Day (1)
      { date: '2026-12-01', time: '10:00:00', punchType: 'in-time', name: 'Seven Thirty', latitude: 0, longitude: 0, distance: 1, accuracy: 1, deviceId: 'd6', sessionId: 's1' },
      { date: '2026-12-01', time: '17:30:00', punchType: 'out-time', name: 'Seven Thirty', latitude: 0, longitude: 0, distance: 1, accuracy: 1, deviceId: 'd6', sessionId: 's1' },
      // 7.75h (7h 45m) -> Full Day (1)
      { date: '2026-12-01', time: '10:00:00', punchType: 'in-time', name: 'Seven FortyFive', latitude: 0, longitude: 0, distance: 1, accuracy: 1, deviceId: 'd7', sessionId: 's1' },
      { date: '2026-12-01', time: '17:45:00', punchType: 'out-time', name: 'Seven FortyFive', latitude: 0, longitude: 0, distance: 1, accuracy: 1, deviceId: 'd7', sessionId: 's1' },
      // 3.5h -> Incomplete (0)
      { date: '2026-12-01', time: '10:00:00', punchType: 'in-time', name: 'Three Half', latitude: 0, longitude: 0, distance: 1, accuracy: 1, deviceId: 'd4', sessionId: 's1' },
      { date: '2026-12-01', time: '13:30:00', punchType: 'out-time', name: 'Three Half', latitude: 0, longitude: 0, distance: 1, accuracy: 1, deviceId: 'd4', sessionId: 's1' }
    ];

    const summary = computeMonthlySummary({ monthStr: '2026-12', daysInMonth: 31, rows, holidays });
    const byName = new Map(summary.employees.map((e) => [e.employeeName, e]));
    assert.equal(byName.get('Exact Four').halfDays, 1);
    assert.equal(byName.get('Exact Four').totalWorkingDays, 0.5);
    assert.equal(byName.get('Exact Four').totalExtraLessMinutes, 0);
    assert.equal(byName.get('Exact Five').halfDays, 1);
    assert.equal(byName.get('Exact Five').totalWorkingDays, 0.5);
    assert.equal(byName.get('Exact Five').totalExtraLessMinutes, 60);
    assert.equal(byName.get('Six Hours').halfDays, 0);
    assert.equal(byName.get('Six Hours').incompleteDays, 1);
    assert.equal(byName.get('Six Hours').totalWorkingDays, 0);
    assert.equal(byName.get('Six Hours').totalExtraLessMinutes, 0);
    assert.equal(byName.get('Seven Fifteen').fullDays, 0);
    assert.equal(byName.get('Seven Fifteen').incompleteDays, 1);
    assert.equal(byName.get('Seven Thirty').fullDays, 1);
    assert.equal(byName.get('Seven Thirty').totalWorkingDays, 1);
    assert.equal(byName.get('Seven Thirty').totalExtraLessMinutes, -30);
    assert.equal(byName.get('Seven FortyFive').fullDays, 1);
    assert.equal(byName.get('Seven FortyFive').totalWorkingDays, 1);
    assert.equal(byName.get('Three Half').halfDays, 0);
    assert.equal(byName.get('Three Half').incompleteDays, 1);
    assert.equal(byName.get('Three Half').totalWorkingDays, 0);
  });

  it('validates allowed employee names ignoring case sensitivity and spaces', async () => {
    const { db } = createMockMysql();
    const empStore = createEmployeeStore(db);

    // Empty allowlist initially allows valid names
    const openCheck = await empStore.resolveSubmittedName('Any Employee');
    assert.deepEqual(openCheck, {
      allowed: true,
      canonicalName: 'Any Employee',
      restricted: false
    });

    await empStore.addEmployees('Varad Upadhye\nAjay Kumar, varadupadhye');
    const list = await empStore.listEmployees();
    assert.equal(list.length, 2); // varadupadhye deduplicated cleanly

    const matched = await empStore.resolveSubmittedName('  VARAD   upadhye ');
    assert.equal(matched.allowed, true);
    assert.equal(matched.restricted, true);
    assert.equal(matched.canonicalName, 'varadupadhye');

    // Update display name casing cleanly via upsert
    await empStore.addEmployees('Varad Upadhye');
    const matchedNoSpace = await empStore.resolveSubmittedName('varadupadhye');
    assert.equal(matchedNoSpace.allowed, true);
    assert.equal(matchedNoSpace.canonicalName, 'Varad Upadhye');

    const rejected = await empStore.resolveSubmittedName('Vinayk Thora');
    assert.equal(rejected.allowed, false);
    assert.equal(rejected.canonicalName, null);

    await empStore.removeEmployee('Ajay Kumar');
    assert.equal((await empStore.resolveSubmittedName('ajaykumar')).allowed, false);

    // Parses "Name <email>" and separate (name, email), validates emails, preserves & resets report_token
    await empStore.addEmployees('Priya Nair <PRIYA@COMPANY.COM>');
    await empStore.addEmployees('Rohan Verma', 'rohan@company.com');
    const withEmails = await empStore.listEmployees();
    const priya = withEmails.find((e) => e.nameKey === 'priyanair');
    const rohan = withEmails.find((e) => e.nameKey === 'rohanverma');
    assert.equal(priya.email, 'priya@company.com');
    assert.equal(rohan.email, 'rohan@company.com');
    assert.equal(priya.reportToken.length, 48);
    // PIN is not auto-generated; stays empty until admin decides a shared or custom PIN
    assert.equal(priya.accessPin, '');
    assert.equal(rohan.accessPin, '');

    // Before admin sets a shared PIN, verification reports not_configured
    assert.equal((await empStore.verifyPinForReport('Priya Nair', '2580', '')).status, 'not_configured');

    // Once admin sets a shared PIN (e.g. '2580'), all employees verify with the same PIN
    assert.equal((await empStore.verifyPinForReport('Priya Nair', '2580', '2580')).status, 'ok');
    assert.equal((await empStore.verifyPinForReport('Rohan Verma', '2580', '2580')).status, 'ok');
    assert.equal((await empStore.verifyPinForReport('Rohan Verma', '9999', '2580')).status, 'invalid');

    // Updating displayName without email/pin preserves existing email and reportToken
    await empStore.addEmployees('Priya Nair');
    const afterReAdd = (await empStore.listEmployees()).find((e) => e.nameKey === 'priyanair');
    assert.equal(afterReAdd.email, 'priya@company.com');
    assert.equal(afterReAdd.reportToken, priya.reportToken);

    // Explicit edit can update email or set an optional custom 4-digit PIN override
    await assert.rejects(
      () => empStore.addEmployees('Bad Email <not-an-email>'),
      (err) => err.statusCode === 400
    );
    await assert.rejects(
      () => empStore.updateEmployee('priyanair', { accessPin: '123' }),
      (err) => err.statusCode === 400
    );
    await empStore.updateEmployee('priyanair', {
      email: 'priya.n@company.com',
      accessPin: '5678'
    });
    const updatedPriya = (await empStore.listEmployees()).find((e) => e.nameKey === 'priyanair');
    assert.equal(updatedPriya.email, 'priya.n@company.com');
    assert.equal(updatedPriya.accessPin, '5678');

    assert.equal((await empStore.verifyPinForReport('Priya Nair', '5678', '2580')).status, 'ok');
    assert.equal((await empStore.verifyPinForReport('Priya Nair', '2580', '2580')).status, 'invalid');

    // Report token verification and reset
    assert.ok(await empStore.verifyReportAccess('priyanair', priya.reportToken));
    assert.equal(await empStore.verifyReportAccess('priyanair', 'wrong-token'), null);
    const resetRes = await empStore.resetReportToken('priyanair');
    assert.notEqual(resetRes.reportToken, priya.reportToken);
    assert.equal(await empStore.verifyReportAccess('priyanair', priya.reportToken), null);
    assert.ok(await empStore.verifyReportAccess('priyanair', resetRes.reportToken));

    // Schema initialization runs idempotently once per db pool
    const schemaCallsBefore = db.getSchemaRuns();
    assert.equal(schemaCallsBefore, 0);
    await Promise.all([ensureSchema(db), ensureSchema(db), empStore.init()]);
    assert.equal(db.getSchemaRuns(), 8); // 8 CREATE TABLE statements run once
  });
});

describe('Phase 2: configurable shift rules, branding, scrypt passwords, and audit logs', () => {
  const testConfig = parseConfig({
    ADMIN_PASSWORD: 'initial-admin-password',
    APP_SECRET: 'my-very-long-random-secret',
    DB_USER: 'attendance_user',
    DB_PASSWORD: 'db-secret-password',
    DB_NAME: 'attendance_db',
    COMPANY_NAME: 'WebDreams Tech'
  });

  it('hashes and verifies admin passwords with scrypt and manages settings in DB', async () => {
    const hash = hashPassword('StrongPass!23');
    assert.match(hash, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
    assert.equal(verifyPasswordHash('StrongPass!23', hash), true);
    assert.equal(verifyPasswordHash('WrongPass!23', hash), false);

    const { db } = createMockMysql();
    const settingsStore = createSettingsStore(db, testConfig);
    await settingsStore.init();

    const initial = await settingsStore.getSettings();
    assert.equal(initial.companyName, 'WebDreams Tech');
    assert.equal(initial.expectedInTime, '10:00');
    assert.equal(initial.fullDayMinMinutes, 450);

    assert.equal((await settingsStore.verifyAdminPassword('initial-admin-password')).ok, true);
    assert.equal((await settingsStore.verifyAdminPassword('wrong')).ok, false);

    await assert.rejects(
      () => settingsStore.changeAdminPassword('wrong', 'NewStrong123'),
      (err) => err.statusCode === 401
    );

    const changed = await settingsStore.changeAdminPassword(
      'initial-admin-password',
      'NewStrongPass!99'
    );
    assert.equal(changed.ok, true);
    assert.equal((await settingsStore.verifyAdminPassword('initial-admin-password')).ok, false);
    assert.equal((await settingsStore.verifyAdminPassword('NewStrongPass!99')).ok, true);

    await assert.rejects(
      () => settingsStore.updateSettings({ halfDayMinMinutes: 300, halfDayMaxMinutes: 240 }),
      (err) => err.statusCode === 400
    );

    const updated = await settingsStore.updateSettings({
      companyName: 'Acme Robotics',
      logoUrl: 'https://example.com/logo.png',
      expectedInTime: '09:30',
      lunchMinWindowMinutes: 30,
      standardShiftMinutes: 480,
      fullDayMinMinutes: 480,
      halfDayMinMinutes: 240,
      halfDayMaxMinutes: 300
    });
    assert.equal(updated.companyName, 'Acme Robotics');
    assert.equal(updated.logoUrl, 'https://example.com/logo.png');
    assert.equal(updated.expectedInTime, '09:30');
    assert.equal(updated.lunchMinWindowMinutes, 30);
  });

  it('applies custom shift rules and branding to Monthly Summary and Excel workbooks', async () => {
    const customRules = {
      expectedInTime: '09:30',
      lunchMinWindowMinutes: 30,
      standardShiftMinutes: 480,
      fullDayMinMinutes: 480,
      halfDayMinMinutes: 240,
      halfDayMaxMinutes: 300
    };
    const rows = [
      // 09:45 in (15m late vs 09:30), 13:00-13:30 lunch (30m min window -> full 30m counted), 18:15 out
      // worked = 195m + 285m = 480m (8.0h) -> Full Day (1)
      { date: '2026-12-01', time: '09:45:00', punchType: 'in-time', name: 'Neha', latitude: 0, longitude: 0, distance: 5, accuracy: 5, deviceId: 'd1', sessionId: 's1' },
      { date: '2026-12-01', time: '13:00:00', punchType: 'lunch-out-time', name: 'Neha', latitude: 0, longitude: 0, distance: 5, accuracy: 5, deviceId: 'd1', sessionId: 's1' },
      { date: '2026-12-01', time: '13:30:00', punchType: 'lunch-in-time', name: 'Neha', latitude: 0, longitude: 0, distance: 5, accuracy: 5, deviceId: 'd1', sessionId: 's1' },
      { date: '2026-12-01', time: '18:15:00', punchType: 'out-time', name: 'Neha', latitude: 0, longitude: 0, distance: 5, accuracy: 5, deviceId: 'd1', sessionId: 's1' }
    ];

    const summary = computeMonthlySummary({
      monthStr: '2026-12',
      daysInMonth: 31,
      rows,
      holidays: [],
      rules: customRules
    });
    assert.equal(summary.employees[0].fullDays, 1);
    assert.equal(summary.employees[0].totalLateMinutes, 15);
    assert.equal(summary.employees[0].totalExtraLessMinutes, 0);

    const buf = await exportMonthlyWorkbookToBuffer({
      monthStr: '2026-12',
      daysInMonth: 31,
      rows,
      holidays: [],
      rules: customRules,
      companyName: 'Acme Robotics'
    });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    assert.equal(wb.company, 'Acme Robotics');
    assert.equal(wb.title, 'Acme Robotics Attendance Report');
  });

  it('records and returns admin audit logs in newest-first order', async () => {
    const { db } = createMockMysql();
    const auditStore = createAuditStore(db);
    await auditStore.init();
    await auditStore.log({ action: 'admin.login', details: 'Signed in', ip: '1.2.3.4' });
    await auditStore.log({ action: 'employee.added', details: 'Added Ajay', ip: '1.2.3.4' });
    const logs = await auditStore.listRecent(10);
    assert.equal(logs.length, 2);
    assert.equal(logs[0].action, 'employee.added');
    assert.equal(logs[1].action, 'admin.login');
  });
});
