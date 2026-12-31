'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const ExcelJS = require('exceljs');

const { parseConfig } = require('../src/config');
const { createSessionStore } = require('../src/sessions');
const { createAttendanceStore } = require('../src/attendance');
const { createHolidayStore } = require('../src/holidays');
const { createEmployeeStore } = require('../src/employees');
const { createSettingsStore } = require('../src/settings');
const { createAuditStore } = require('../src/audit');
const { createQueryStore } = require('../src/queries');
const { createApp } = require('../src/routes');
const { generateQrToken, generateStaticQrToken, getSlot } = require('../src/token');
const { createMockMysql } = require('./helpers/mockMysql');

function createTestContext(overrides = {}) {
  const config = parseConfig({
    ADMIN_PASSWORD: 'admin-test-password',
    APP_SECRET: 'super-secret-signing-key-for-tests',
    DB_USER: 'test_user',
    DB_PASSWORD: 'test_password',
    DB_NAME: 'attendance_test',
    COMPANY_NAME: 'Test Corp',
    COMPANY_LAT: '28.6139',
    COMPANY_LNG: '77.2090',
    RADIUS_METERS: '100',
    SESSION_MINUTES: '20',
    QR_ROTATE_SECONDS: '30',
    MAX_ACCURACY_METERS: '100',
    TIMEZONE: 'Asia/Kolkata',
    ...overrides
  });

  const { db } = createMockMysql();
  const sessionStore = createSessionStore(db);
  const attendanceStore = createAttendanceStore(db, config.timezone);
  const holidayStore = createHolidayStore(db);
  const employeeStore = createEmployeeStore(db);
  const settingsStore = createSettingsStore(db, config);
  const auditStore = createAuditStore(db);
  const queryStore = createQueryStore(db);

  return {
    config,
    db,
    sessionStore,
    attendanceStore,
    holidayStore,
    employeeStore,
    settingsStore,
    auditStore,
    queryStore,
    async start(appOptions = {}) {
      await Promise.all([
        sessionStore.init(),
        attendanceStore.init(),
        holidayStore.init(),
        employeeStore.init(),
        settingsStore.init(),
        auditStore.init(),
        queryStore.init()
      ]);
      const app = createApp(
        config,
        {
          db,
          sessionStore,
          attendanceStore,
          holidayStore,
          employeeStore,
          settingsStore,
          auditStore,
          queryStore
        },
        appOptions
      );
      const server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const baseUrl = `http://127.0.0.1:${server.address().port}`;
      return { server, baseUrl };
    }
  };
}

async function loginAdmin(baseUrl, password = 'admin-test-password') {
  const res = await fetch(`${baseUrl}/api/admin/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password })
  });
  const setCookie = res.headers.get('set-cookie') || '';
  return { res, cookie: setCookie.split(';')[0], setCookie };
}

describe('QR and attendance API (MySQL-backed)', () => {
  let ctx;
  let server;
  let baseUrl;

  beforeEach(async () => {
    ctx = createTestContext();
    ({ server, baseUrl } = await ctx.start({ disableRateLimit: true }));
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('GET /api/qr auto-opens always-open session without exposing secrets', async () => {
    const noCoordsCtx = createTestContext({ COMPANY_LAT: '', COMPANY_LNG: '' });
    const startedNoCoords = await noCoordsCtx.start({ disableRateLimit: true });
    try {
      const closedRes = await fetch(`${startedNoCoords.baseUrl}/api/qr`);
      assert.equal(closedRes.status, 200);
      assert.equal(closedRes.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await closedRes.json(), {
        open: false,
        companyName: 'Test Corp',
        logoUrl: ''
      });
    } finally {
      await new Promise((resolve) => startedNoCoords.server.close(resolve));
    }

    const openRes = await fetch(`${baseUrl}/api/qr?p=lunch-out-time`);
    assert.equal(openRes.status, 200);
    assert.equal(openRes.headers.get('cache-control'), 'no-store');
    const body = await openRes.json();

    assert.equal(body.open, true);
    assert.equal(body.alwaysOpen, true);
    assert.equal(body.staticQr, true);
    assert.ok(body.qrDataUrl.startsWith('data:image/png;base64,'));
    assert.equal(typeof body.secondsLeft, 'number');
    assert.ok(body.secondsLeft > 0);
    assert.ok(body.sessionEndsAt);

    // Second fetch produces the exact same static QR image
    const openRes2 = await fetch(`${baseUrl}/api/qr?p=lunch-out-time`);
    const body2 = await openRes2.json();
    assert.equal(body2.qrDataUrl, body.qrDataUrl);

    const active = await ctx.sessionStore.getActiveSession();
    const staticTok = generateStaticQrToken(active.secret, active.id);
    const serialized = JSON.stringify(body);
    assert.equal(serialized.includes(active.secret), false);
    assert.equal(serialized.includes(ctx.config.appSecret), false);
    assert.equal(serialized.includes(staticTok), false);
    assert.equal('token' in body, false);
    assert.equal('secret' in body, false);

    // Optional rotating mode when QR_STATIC=false
    const rotCtx = createTestContext({ QR_STATIC: 'false' });
    const startedRot = await rotCtx.start({ disableRateLimit: true });
    try {
      const rotRes = await fetch(`${startedRot.baseUrl}/api/qr`);
      assert.equal(rotRes.status, 200);
      const rotBody = await rotRes.json();
      assert.equal(rotBody.staticQr, false);
    } finally {
      await new Promise((resolve) => startedRot.server.close(resolve));
    }
  });

  it('enforces all POST /api/attendance validation rules in order', async () => {
    // Rule 1: invalid name
    let res = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'missing', token: 'bad', name: 'A' })
    });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /Name/);

    res = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'missing', token: 'bad', name: 'User123' })
    });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /Name/);

    // Rule 1b: missing/invalid punchType
    res = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'nonexistent',
        token: 'bad',
        name: "Ángel O'Connor-Smith",
        punchType: 'invalid-type'
      })
    });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /in-time/);

    // Rule 2: session missing or closed
    res = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'nonexistent',
        token: 'bad',
        name: "Ángel O'Connor-Smith",
        punchType: 'in-time'
      })
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'Session is closed');

    // Start session
    const session = await ctx.sessionStore.startSession({
      minutes: 20,
      lat: 28.6139,
      lng: 77.209,
      radius: 100
    });
    const validToken = generateStaticQrToken(session.secret, session.id);

    // Rule 3: invalid token
    res = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        token: '0000000000000000',
        name: 'Aarav Sharma',
        punchType: 'in-time',
        deviceId: 'dev-1',
        lat: 999,
        lng: 999
      })
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'QR expired, please scan again');

    // Rule 4: invalid coordinates
    res = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        token: validToken,
        name: 'Aarav Sharma',
        punchType: 'in-time',
        deviceId: 'dev-1',
        lat: 95,
        lng: 77.209,
        accuracy: 10
      })
    });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /coordinates/i);

    // Rule 5: accuracy > MAX_ACCURACY_METERS
    res = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        token: validToken,
        name: 'Aarav Sharma',
        punchType: 'in-time',
        deviceId: 'dev-1',
        lat: 28.6139,
        lng: 77.209,
        accuracy: 150
      })
    });
    assert.equal(res.status, 400);
    assert.equal(
      (await res.json()).error,
      'Location is not accurate enough, move near a window or outdoors and try again'
    );

    // Rule 6: outside radius -> 403
    res = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        token: validToken,
        name: 'Aarav Sharma',
        punchType: 'in-time',
        deviceId: 'dev-1',
        lat: 28.616,
        lng: 77.209,
        accuracy: 15
      })
    });
    assert.equal(res.status, 403);
    assert.match((await res.json()).error, /^You are \d+ m away; you must be within 100 m$/);

    // Valid submissions succeed for each of the 4 boxes once per day per device
    const allTypes = ['in-time', 'lunch-out-time', 'lunch-in-time', 'out-time'];
    let deviceCookie = '';
    for (const punchType of allTypes) {
      res = await fetch(`${baseUrl}/api/attendance`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(deviceCookie ? { cookie: deviceCookie } : {})
        },
        body: JSON.stringify({
          sessionId: session.id,
          token: validToken,
          name: 'आरव शर्मा',
          punchType,
          deviceId: 'dev-1',
          lat: 28.614,
          lng: 77.209,
          accuracy: 12
        })
      });
      assert.equal(res.status, 201);
      const body = await res.json();
      assert.equal(body.row.punchType, punchType);
      const setCookie = res.headers.get('set-cookie') || '';
      assert.match(setCookie.toLowerCase(), /httponly/);
      assert.match(setCookie.toLowerCase(), /samesite=strict/);
      deviceCookie = setCookie.split(';')[0];
    }

    // Rule 7a: repeating any type with same deviceId without cookie -> 409
    res = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        token: validToken,
        name: 'Someone Else',
        punchType: 'in-time',
        deviceId: 'dev-1',
        lat: 28.614,
        lng: 77.209,
        accuracy: 12
      })
    });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error, 'In Time attendance already marked today from this device');

    // Rule 7b: new deviceId (localStorage cleared) WITH cookie -> 409
    res = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: deviceCookie },
      body: JSON.stringify({
        sessionId: session.id,
        token: validToken,
        name: 'Someone Else',
        punchType: 'out-time',
        deviceId: 'brand-new-device-id',
        lat: 28.614,
        lng: 77.209,
        accuracy: 12
      })
    });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error, 'Out Time attendance already marked today from this device');

    // Also verify partial localStorage clear tracks marked types in cookie
    let partialCookie = '';
    for (const punchType of ['in-time', 'lunch-out-time']) {
      res = await fetch(`${baseUrl}/api/attendance`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(partialCookie ? { cookie: partialCookie } : {})
        },
        body: JSON.stringify({
          sessionId: session.id,
          token: validToken,
          name: 'Partial User',
          punchType,
          deviceId: 'dev-partial-a',
          lat: 28.614,
          lng: 77.209,
          accuracy: 12
        })
      });
      assert.equal(res.status, 201);
      partialCookie = (res.headers.get('set-cookie') || '').split(';')[0];
    }
    // Same type after clearing localStorage -> 409
    res = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: partialCookie },
      body: JSON.stringify({
        sessionId: session.id,
        token: validToken,
        name: 'Partial User',
        punchType: 'in-time',
        deviceId: 'dev-partial-b',
        lat: 28.614,
        lng: 77.209,
        accuracy: 12
      })
    });
    assert.equal(res.status, 409);

    // Remaining types succeed with new deviceId
    for (const punchType of ['lunch-in-time', 'out-time']) {
      res = await fetch(`${baseUrl}/api/attendance`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: partialCookie },
        body: JSON.stringify({
          sessionId: session.id,
          token: validToken,
          name: 'Partial User',
          punchType,
          deviceId: 'dev-partial-b',
          lat: 28.614,
          lng: 77.209,
          accuracy: 12
        })
      });
      assert.equal(res.status, 201);
      partialCookie = (res.headers.get('set-cookie') || '').split(';')[0];
    }

    // Rule 7c: same employee name from Incognito/another browser (new deviceId, no cookie) -> 409 for same punchType
    res = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        token: validToken,
        name: 'Varad Upadhye',
        punchType: 'in-time',
        deviceId: 'incognito-dev-1',
        lat: 28.614,
        lng: 77.209,
        accuracy: 12
      })
    });
    assert.equal(res.status, 201);

    res = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        token: validToken,
        name: '  varad   UPADHYE  ',
        punchType: 'in-time',
        deviceId: 'other-browser-dev-2',
        lat: 28.614,
        lng: 77.209,
        accuracy: 12
      })
    });
    assert.equal(res.status, 409);
    assert.match((await res.json()).error, /In Time attendance already marked today for/);

    // Different punchType for the same name still succeeds
    res = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        token: validToken,
        name: 'varad upadhye',
        punchType: 'lunch-out-time',
        deviceId: 'other-browser-dev-3',
        lat: 28.614,
        lng: 77.209,
        accuracy: 12
      })
    });
    assert.equal(res.status, 201);

    // Closed early session rejects submissions
    await ctx.sessionStore.endSession(session.id);
    res = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        token: validToken,
        name: 'Another Person',
        punchType: 'in-time',
        deviceId: 'dev-2',
        lat: 28.614,
        lng: 77.209,
        accuracy: 12
      })
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'Session is closed');
  });

  it('handles admin auth, location settings update, attendance table, and Excel export', async () => {
    const unauth = await fetch(`${baseUrl}/api/admin/attendance`);
    assert.equal(unauth.status, 401);

    const bad = await loginAdmin(baseUrl, 'wrong');
    assert.equal(bad.res.status, 401);

    const { res: loginRes, cookie, setCookie } = await loginAdmin(baseUrl);
    assert.equal(loginRes.status, 200);
    assert.match(setCookie.toLowerCase(), /httponly/);
    assert.match(setCookie.toLowerCase(), /samesite=strict/);
    assert.doesNotMatch(setCookie.toLowerCase(), /max-age=/);
    assert.doesNotMatch(setCookie.toLowerCase(), /expires=/);

    const settingsRes = await fetch(`${baseUrl}/api/admin/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ lat: 15.3597, lng: 75.1361, radius: 150 })
    });
    assert.equal(settingsRes.status, 200);
    const settingsJson = await settingsRes.json();
    assert.equal(settingsJson.ok, true);
    assert.equal(settingsJson.session.lat, 15.3597);
    assert.equal(settingsJson.session.lng, 75.1361);
    assert.equal(settingsJson.session.radius, 150);

    const sessionInfoRes = await fetch(`${baseUrl}/api/admin/session`, {
      headers: { cookie }
    });
    assert.equal(sessionInfoRes.status, 200);
    const sessionInfo = await sessionInfoRes.json();
    assert.equal(sessionInfo.activeSession.lat, 15.3597);
    assert.equal(sessionInfo.activeSession.radius, 150);

    const active = await ctx.sessionStore.getActiveSession();
    const tok = generateStaticQrToken(active.secret, active.id);

    // Old coordinates are now rejected against the updated geofence
    const oldLocRes = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: active.id,
        token: tok,
        name: 'Out User',
        punchType: 'in-time',
        deviceId: 'dev-old-loc',
        lat: 28.6139,
        lng: 77.209,
        accuracy: 10
      })
    });
    assert.equal(oldLocRes.status, 403);

    const formulaInRes = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: active.id,
        token: tok,
        name: '-Formula Name',
        punchType: 'in-time',
        deviceId: 'dev-export-1',
        lat: 15.3597,
        lng: 75.1361,
        accuracy: 10
      })
    });
    assert.equal(formulaInRes.status, 201);

    const formulaLunchOutRes = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: active.id,
        token: tok,
        name: '-Formula Name',
        punchType: 'lunch-out-time',
        deviceId: 'dev-export-1',
        lat: 15.3597,
        lng: 75.1361,
        accuracy: 10
      })
    });
    assert.equal(formulaLunchOutRes.status, 201);

    const inUserRes = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: active.id,
        token: tok,
        name: 'In User',
        punchType: 'in-time',
        deviceId: 'dev-export-2',
        lat: 15.3597,
        lng: 75.1361,
        accuracy: 10
      })
    });
    assert.equal(inUserRes.status, 201);

    const listRes = await fetch(`${baseUrl}/api/admin/attendance`, { headers: { cookie } });
    assert.equal(listRes.status, 200);
    const { rows } = await listRes.json();
    assert.equal(rows.length, 3);
    assert.equal(rows[0].punchType, 'in-time');
    assert.equal(rows[0].name, "'-Formula Name");
    assert.equal(rows[1].punchType, 'lunch-out-time');
    assert.equal(rows[1].name, "'-Formula Name");

    const filteredListRes = await fetch(
      `${baseUrl}/api/admin/attendance?type=in-time`,
      { headers: { cookie } }
    );
    assert.equal(filteredListRes.status, 200);
    const filteredList = await filteredListRes.json();
    assert.equal(filteredList.rows.length, 2);
    assert.equal(filteredList.rows[1].name, 'In User');

    const exportAll = await fetch(`${baseUrl}/api/admin/export`, { headers: { cookie } });
    assert.equal(exportAll.status, 200);
    assert.equal(
      exportAll.headers.get('content-disposition'),
      'attachment; filename="attendance-all.xlsx"'
    );
    const buf = Buffer.from(await exportAll.arrayBuffer());
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    const ws = wb.getWorksheet('Attendance');
    assert.equal(ws.rowCount, 4);
    assert.equal(ws.getRow(2).getCell(3).value, 'in-time');
    assert.equal(ws.getRow(2).getCell(4).value, "'-Formula Name");
    assert.equal(ws.getRow(3).getCell(3).value, 'lunch-out-time');
    assert.equal(ws.getRow(3).getCell(4).value, "'-Formula Name");
    assert.equal(wb.getWorksheet('In Time').rowCount, 3);
    assert.equal(wb.getWorksheet('Lunch Out Time').rowCount, 2);
    assert.equal(wb.getWorksheet('Lunch In Time').rowCount, 1);
    assert.equal(wb.getWorksheet('Out Time').rowCount, 1);

    const exportFiltered = await fetch(
      `${baseUrl}/api/admin/export?type=lunch-out-time`,
      { headers: { cookie } }
    );
    assert.equal(exportFiltered.status, 200);
    assert.equal(
      exportFiltered.headers.get('content-disposition'),
      'attachment; filename="attendance-all-lunch-out-time.xlsx"'
    );
    const filteredWb = new ExcelJS.Workbook();
    await filteredWb.xlsx.load(Buffer.from(await exportFiltered.arrayBuffer()));
    assert.equal(filteredWb.worksheets.length, 1);
    assert.equal(filteredWb.getWorksheet('Attendance').rowCount, 2);

    const exportDate = await fetch(`${baseUrl}/api/admin/export?date=2099-01-01`, {
      headers: { cookie }
    });
    assert.equal(exportDate.status, 200);
    assert.equal(
      exportDate.headers.get('content-disposition'),
      'attachment; filename="attendance-2099-01-01.xlsx"'
    );
    const emptyWb = new ExcelJS.Workbook();
    await emptyWb.xlsx.load(Buffer.from(await exportDate.arrayBuffer()));
    assert.equal(emptyWb.getWorksheet('Attendance').rowCount, 1);
  });

  it('blocks duplicate attendance across Incognito mode and different browsers', async () => {
    const session = await ctx.sessionStore.startSession({
      minutes: 20,
      lat: 28.6139,
      lng: 77.209,
      radius: 100
    });
    const tok = generateStaticQrToken(session.secret, session.id);

    // 1. Normal Chrome marks in-time for Priya Nair
    const chromeRes = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        token: tok,
        name: 'Priya Nair',
        punchType: 'in-time',
        deviceId: 'chrome-normal-1',
        lat: 28.6139,
        lng: 77.209,
        accuracy: 10
      })
    });
    assert.equal(chromeRes.status, 201);

    // 2. Chrome Incognito (fresh deviceId, no cookies) tries same name with extra spaces -> 409
    const incognitoRes = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        token: tok,
        name: '  priya   nair ',
        punchType: 'in-time',
        deviceId: 'chrome-incognito-1',
        lat: 28.6139,
        lng: 77.209,
        accuracy: 10
      })
    });
    assert.equal(incognitoRes.status, 409);
    assert.match((await incognitoRes.json()).error, /In Time attendance already marked today/);

    // 3. Firefox (fresh deviceId, no cookies) tries uppercase name -> 409
    const firefoxRes = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        token: tok,
        name: 'PRIYA NAIR',
        punchType: 'in-time',
        deviceId: 'firefox-1',
        lat: 28.6139,
        lng: 77.209,
        accuracy: 10
      })
    });
    assert.equal(firefoxRes.status, 409);

    // 4. Same Incognito tab gets its own cookie when marking for another employee, then blocks second in-time from that tab
    const incognitoOtherRes = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        token: tok,
        name: 'Rohan Verma',
        punchType: 'in-time',
        deviceId: 'chrome-incognito-1',
        lat: 28.6139,
        lng: 77.209,
        accuracy: 10
      })
    });
    assert.equal(incognitoOtherRes.status, 201);
    const incognitoCookie = (incognitoOtherRes.headers.get('set-cookie') || '').split(';')[0];

    const incognitoReplayRes = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: incognitoCookie },
      body: JSON.stringify({
        sessionId: session.id,
        token: tok,
        name: 'Neha Patel',
        punchType: 'in-time',
        deviceId: 'chrome-incognito-new-uuid',
        lat: 28.6139,
        lng: 77.209,
        accuracy: 10
      })
    });
    assert.equal(incognitoReplayRes.status, 409);
    assert.equal(
      (await incognitoReplayRes.json()).error,
      'In Time attendance already marked today from this device'
    );

    // 5. Priya Nair marking a different punchType from Safari -> 201
    const safariLunchRes = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        token: tok,
        name: 'Priya Nair',
        punchType: 'lunch-out-time',
        deviceId: 'safari-1',
        lat: 28.6139,
        lng: 77.209,
        accuracy: 10
      })
    });
    assert.equal(safariLunchRes.status, 201);
  });

  it('handles monthly holidays, Sunday marking, and monthly summary Excel export', async () => {
    const { cookie } = await loginAdmin(baseUrl);

    // Mark all Sundays in 2026-12 (4 Sundays)
    const sunRes = await fetch(`${baseUrl}/api/admin/holidays/sundays`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ month: '2026-12' })
    });
    assert.equal(sunRes.status, 200);
    assert.equal((await sunRes.json()).markedCount, 4);

    // Add a National Holiday
    const natRes = await fetch(`${baseUrl}/api/admin/holidays`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ date: '2026-12-25', label: 'Christmas' })
    });
    assert.equal(natRes.status, 201);

    // Record all 4 punches on 2026-12-24 for Priya Nair:
    // 10:00 IST (04:30Z), 13:00 IST (07:30Z), 14:00 IST (08:30Z), 19:00 IST (13:30Z) -> 8 hrs = 1 full day, 0 late, 0 extra
    // and Rohan Verma: 10:30 IST (05:00Z) to 15:00 IST (09:30Z) -> 4.5 hrs = 0.5 half day, 30m late, +30m vs 240m Half Day target
    const active = await ctx.sessionStore.ensureActiveSession({
      lat: 28.6139,
      lng: 77.209,
      radius: 100
    });
    for (const [isoUtc, punchType] of [
      ['2026-12-24T04:30:00.000Z', 'in-time'],
      ['2026-12-24T07:30:00.000Z', 'lunch-out-time'],
      ['2026-12-24T08:30:00.000Z', 'lunch-in-time'],
      ['2026-12-24T13:30:00.000Z', 'out-time']
    ]) {
      await ctx.attendanceStore.appendAttendanceIfAllowed({
        name: 'Priya Nair',
        punchType,
        lat: 28.6139,
        lng: 77.209,
        distanceMeters: 10,
        accuracy: 10,
        deviceId: 'dev-m1',
        sessionId: active.id,
        timestamp: Date.parse(isoUtc)
      });
    }
    for (const [isoUtc, punchType] of [
      ['2026-12-24T05:00:00.000Z', 'in-time'],
      ['2026-12-24T07:00:00.000Z', 'lunch-out-time'],
      ['2026-12-24T08:00:00.000Z', 'lunch-in-time'],
      ['2026-12-24T10:30:00.000Z', 'out-time']
    ]) {
      await ctx.attendanceStore.appendAttendanceIfAllowed({
        name: 'Rohan Verma',
        punchType,
        lat: 28.6139,
        lng: 77.209,
        distanceMeters: 10,
        accuracy: 10,
        deviceId: 'dev-m2',
        sessionId: active.id,
        timestamp: Date.parse(isoUtc)
      });
    }

    const holGet = await fetch(`${baseUrl}/api/admin/holidays?month=2026-12`, {
      headers: { cookie }
    });
    assert.equal(holGet.status, 200);
    const holData = await holGet.json();
    assert.equal(holData.daysInMonth, 31);
    assert.equal(holData.holidayCount, 5);
    assert.equal(holData.allocatedWorkingDays, 26);
    assert.equal(holData.employees.length, 2);
    assert.equal(holData.employees[0].employeeName, 'Priya Nair');
    assert.equal(holData.employees[0].fullDays, 1);
    assert.equal(holData.employees[0].halfDays, 0);
    assert.equal(holData.employees[0].totalWorkingDays, 1);
    assert.equal(holData.employees[0].lateCount, 0);
    assert.equal(holData.employees[0].leaveDays, 25);
    assert.equal(holData.employees[1].employeeName, 'Rohan Verma');
    assert.equal(holData.employees[1].fullDays, 0);
    assert.equal(holData.employees[1].halfDays, 1);
    assert.equal(holData.employees[1].totalWorkingDays, 0.5);
    assert.equal(holData.employees[1].lateCount, 1);
    assert.equal(holData.employees[1].totalLateMinutes, 30);
    assert.equal(holData.employees[1].totalExtraLessMinutes, 30);
    assert.equal(holData.employees[1].totalExtraLessFormatted, '+0h 30m (+30m)');
    assert.equal(holData.employees[1].leaveDays, 25.5);

    // Export monthly Excel
    const expRes = await fetch(`${baseUrl}/api/admin/export?month=2026-12`, {
      headers: { cookie }
    });
    assert.equal(expRes.status, 200);
    assert.equal(
      expRes.headers.get('content-disposition'),
      'attachment; filename="attendance-2026-12.xlsx"'
    );
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(await expRes.arrayBuffer()));
    const summaryWs = wb.getWorksheet('Monthly Summary');
    assert.ok(summaryWs);
    assert.equal(summaryWs.rowCount, 3);
    assert.equal(summaryWs.getRow(2).getCell(1).value, 'Priya Nair');
    assert.equal(summaryWs.getRow(2).getCell(8).value, 1);
    assert.equal(summaryWs.getRow(2).getCell(10).value, 25);
    assert.equal(summaryWs.getRow(3).getCell(1).value, 'Rohan Verma');
    assert.equal(summaryWs.getRow(3).getCell(8).value, 0.5);
    assert.equal(summaryWs.getRow(3).getCell(11).value, 1);
    assert.equal(summaryWs.getRow(3).getCell(12).value, 30);
    assert.equal(summaryWs.getRow(3).getCell(13).value, '+0h 30m (+30m)');
    assert.ok(wb.getWorksheet('Daily Log'));
    assert.equal(wb.getWorksheet('Daily Log').rowCount, 3);
    assert.equal(wb.getWorksheet('Holidays').rowCount, 6);

    // Remove a holiday and verify allocated working days increases
    const delRes = await fetch(`${baseUrl}/api/admin/holidays/2026-12-25`, {
      method: 'DELETE',
      headers: { cookie }
    });
    assert.equal(delRes.status, 200);
    const afterDel = await (await fetch(`${baseUrl}/api/admin/holidays?month=2026-12`, {
      headers: { cookie }
    })).json();
    assert.equal(afterDel.holidayCount, 4);
    assert.equal(afterDel.allocatedWorkingDays, 27);
  });

  it('enforces rate limiting on login attempts even behind a proxy', async () => {
    const rlCtx = createTestContext();
    const { server: rlServer, baseUrl: rlBase } = await rlCtx.start({ disableRateLimit: false });
    try {
      for (let i = 0; i < 5; i++) {
        const res = await fetch(`${rlBase}/api/admin/login`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': '203.0.113.10'
          },
          body: JSON.stringify({ password: 'wrong' })
        });
        assert.equal(res.status, 401);
      }
      const blocked = await fetch(`${rlBase}/api/admin/login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': '203.0.113.10'
        },
        body: JSON.stringify({ password: 'wrong' })
      });
      assert.equal(blocked.status, 429);
    } finally {
      await new Promise((resolve) => rlServer.close(resolve));
    }
  });

  it('enforces strict sequential punches and returns current sequence status', async () => {
    const active = await ctx.sessionStore.ensureActiveSession({
      lat: 28.6139,
      lng: 77.209,
      radius: 100
    });
    const tok = generateStaticQrToken(active.secret, active.id);
    const deviceId = 'dev-seq-1';

    // Status initially expects in-time
    let statusRes = await fetch(
      `${baseUrl}/api/attendance/status?s=${encodeURIComponent(active.id)}&t=${encodeURIComponent(tok)}&d=${encodeURIComponent(deviceId)}`
    );
    assert.equal(statusRes.status, 200);
    let statusJson = await statusRes.json();
    assert.deepEqual(statusJson.markedTypes, []);
    assert.equal(statusJson.nextType, 'in-time');

    // Out-of-order punches before in-time are rejected
    for (const badType of ['lunch-out-time', 'lunch-in-time', 'out-time']) {
      const badRes = await fetch(`${baseUrl}/api/attendance`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: active.id,
          token: tok,
          name: 'Alice',
          punchType: badType,
          deviceId,
          lat: 28.614,
          lng: 77.209,
          accuracy: 10
        })
      });
      assert.equal(badRes.status, 400);
      const badJson = await badRes.json();
      assert.equal(badJson.expectedType, 'in-time');
    }

    // 1. In Time succeeds
    let res = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: active.id,
        token: tok,
        name: 'Alice',
        punchType: 'in-time',
        deviceId,
        lat: 28.614,
        lng: 77.209,
        accuracy: 10
      })
    });
    assert.equal(res.status, 201);
    let body = await res.json();
    assert.equal(body.nextType, 'lunch-out-time');

    // Even from a fresh Incognito/other device, same employee name cannot jump to out-time
    const incognitoSkip = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: active.id,
        token: tok,
        name: 'alice',
        punchType: 'out-time',
        deviceId: 'dev-seq-incognito',
        lat: 28.614,
        lng: 77.209,
        accuracy: 10
      })
    });
    assert.equal(incognitoSkip.status, 400);
    assert.equal((await incognitoSkip.json()).expectedType, 'lunch-out-time');

    // 2. Lunch Out Time -> 3. Lunch In Time -> 4. Out Time
    for (const [punchType, expectedNext] of [
      ['lunch-out-time', 'lunch-in-time'],
      ['lunch-in-time', 'out-time'],
      ['out-time', null]
    ]) {
      res = await fetch(`${baseUrl}/api/attendance`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: active.id,
          token: tok,
          name: 'Alice',
          punchType,
          deviceId,
          lat: 28.614,
          lng: 77.209,
          accuracy: 10
        })
      });
      assert.equal(res.status, 201);
      body = await res.json();
      assert.equal(body.nextType, expectedNext);
    }

    // Status now shows all 4 done and nextType = null
    statusRes = await fetch(
      `${baseUrl}/api/attendance/status?s=${encodeURIComponent(active.id)}&t=${encodeURIComponent(tok)}&d=${encodeURIComponent(deviceId)}`
    );
    assert.equal(statusRes.status, 200);
    statusJson = await statusRes.json();
    assert.deepEqual(statusJson.markedTypes, [
      'in-time',
      'lunch-out-time',
      'lunch-in-time',
      'out-time'
    ]);
    assert.equal(statusJson.nextType, null);
  });

  it('enforces admin-managed employee allowlist ignoring case sensitivity and spaces', async () => {
    const unauth = await fetch(`${baseUrl}/api/admin/employees`);
    assert.equal(unauth.status, 401);

    const { cookie } = await loginAdmin(baseUrl);
    const addRes = await fetch(`${baseUrl}/api/admin/employees`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ names: 'Varad Upadhye\nAjay Kumar, Deepali Gotadke' })
    });
    assert.equal(addRes.status, 201);
    const addJson = await addRes.json();
    assert.equal(addJson.allowlistActive, true);
    assert.equal(addJson.employees.length, 3);

    const active = await ctx.sessionStore.ensureActiveSession({
      lat: 28.6139,
      lng: 77.209,
      radius: 100
    });
    const tok = generateStaticQrToken(active.secret, active.id);

    // Public attendance status returns registered employee names for the phone dropdown
    const statusRes = await fetch(
      `${baseUrl}/api/attendance/status?s=${encodeURIComponent(active.id)}&t=${encodeURIComponent(tok)}&d=dev-wl-1`
    );
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.deepEqual(statusJson.employees, [
      'Ajay Kumar',
      'Deepali Gotadke',
      'Varad Upadhye'
    ]);

    // Unlisted / misspelled name is rejected with 403
    const unlistedRes = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: active.id,
        token: tok,
        name: 'Vinayk Thora',
        punchType: 'in-time',
        deviceId: 'dev-wl-bad',
        lat: 28.614,
        lng: 77.209,
        accuracy: 10
      })
    });
    assert.equal(unlistedRes.status, 403);
    assert.match((await unlistedRes.json()).error, /registered employee list/i);

    // Listed name without spaces and in lowercase matches canonical display name
    const noSpaceRes = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: active.id,
        token: tok,
        name: '  varadupadhye  ',
        punchType: 'in-time',
        deviceId: 'dev-wl-1',
        lat: 28.614,
        lng: 77.209,
        accuracy: 10
      })
    });
    assert.equal(noSpaceRes.status, 201);
    assert.equal((await noSpaceRes.json()).row.name, 'Varad Upadhye');

    // Duplicate check catches uppercase + extra spaces as same person across browsers
    const dupRes = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: active.id,
        token: tok,
        name: 'VARAD   UPADHYE',
        punchType: 'in-time',
        deviceId: 'dev-wl-other',
        lat: 28.614,
        lng: 77.209,
        accuracy: 10
      })
    });
    assert.equal(dupRes.status, 409);

    // Removing employee blocks subsequent attendance for that name
    const delRes = await fetch(`${baseUrl}/api/admin/employees/varadupadhye`, {
      method: 'DELETE',
      headers: { cookie }
    });
    assert.equal(delRes.status, 200);

    const afterDelRes = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: active.id,
        token: tok,
        name: 'Varad Upadhye',
        punchType: 'lunch-out-time',
        deviceId: 'dev-wl-1',
        lat: 28.614,
        lng: 77.209,
        accuracy: 10
      })
    });
    assert.equal(afterDelRes.status, 403);
  });

  it('exposes /api/health endpoint checking DB connectivity', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), {
      ok: true,
      db: 'ok',
      companyName: 'Test Corp'
    });
  });

  it('serves routes and static assets cleanly under a PUBLIC_BASE_URL subpath', async () => {
    const subCtx = createTestContext({
      PUBLIC_BASE_URL: 'http://66.116.253.125/~attandenceprojec/'
    });
    const { server: subServer, baseUrl: subBase } = await subCtx.start({
      disableRateLimit: true
    });
    try {
      const healthRes = await fetch(`${subBase}/~attandenceprojec/api/health`);
      assert.equal(healthRes.status, 200);
      assert.equal((await healthRes.json()).ok, true);

      const pageRes = await fetch(`${subBase}/~attandenceprojec/`);
      assert.equal(pageRes.status, 200);
      const html = await pageRes.text();
      assert.match(html, /href="styles\.css"/);

      const noSlashRes = await fetch(`${subBase}/~attandenceprojec`, { redirect: 'manual' });
      assert.equal(noSlashRes.status, 301);
      assert.equal(noSlashRes.headers.get('location'), '/~attandenceprojec/');

      const { cookie } = await loginAdmin(`${subBase}/~attandenceprojec`);
      const sessRes = await fetch(`${subBase}/~attandenceprojec/api/admin/session`, {
        headers: { cookie }
      });
      assert.equal(sessRes.status, 200);
      assert.equal(
        (await sessRes.json()).publicBaseUrl,
        'http://66.116.253.125/~attandenceprojec'
      );
    } finally {
      await new Promise((resolve) => subServer.close(resolve));
    }
  });

  it('supports company branding, configurable shift rules, admin password change, and audit logs', async () => {
    const { cookie: oldCookie } = await loginAdmin(baseUrl);

    const updateRes = await fetch(`${baseUrl}/api/admin/company-settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie: oldCookie },
      body: JSON.stringify({
        companyName: 'Sunrise Logistics',
        logoUrl: 'https://example.com/sunrise.png',
        expectedInTime: '09:30',
        lunchMinWindowMinutes: 30,
        standardShiftMinutes: 480,
        fullDayMinMinutes: 480,
        halfDayMinMinutes: 240,
        halfDayMaxMinutes: 300
      })
    });
    assert.equal(updateRes.status, 200);
    const updatedJson = await updateRes.json();
    assert.equal(updatedJson.settings.companyName, 'Sunrise Logistics');

    // Public endpoints reflect updated branding
    const qrJson = await (await fetch(`${baseUrl}/api/qr`)).json();
    assert.equal(qrJson.companyName, 'Sunrise Logistics');
    assert.equal(qrJson.logoUrl, 'https://example.com/sunrise.png');

    const healthJson = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(healthJson.companyName, 'Sunrise Logistics');

    // Changing admin password returns a new valid cookie and invalidates the old session
    const pwRes = await fetch(`${baseUrl}/api/admin/password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: oldCookie },
      body: JSON.stringify({
        currentPassword: 'admin-test-password',
        newPassword: 'BrandNewPassword!2026'
      })
    });
    assert.equal(pwRes.status, 200);
    const newCookie = (pwRes.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(newCookie);

    const oldCookieRes = await fetch(`${baseUrl}/api/admin/company-settings`, {
      headers: { cookie: oldCookie }
    });
    assert.equal(oldCookieRes.status, 401);

    const oldPwLogin = await loginAdmin(baseUrl, 'admin-test-password');
    assert.equal(oldPwLogin.res.status, 401);

    const newPwLogin = await loginAdmin(baseUrl, 'BrandNewPassword!2026');
    assert.equal(newPwLogin.res.status, 200);

    // Audit log captured login, branding/shift update, failed old login, and password change
    const auditRes = await fetch(`${baseUrl}/api/admin/audit?limit=10`, {
      headers: { cookie: newCookie }
    });
    assert.equal(auditRes.status, 200);
    const { logs } = await auditRes.json();
    const actions = logs.map((l) => l.action);
    assert.ok(actions.includes('settings.shift_branding'));
    assert.ok(actions.includes('admin.password_changed'));
    assert.ok(actions.includes('admin.login_failed'));
  });

  it('supports employee email, personal report_token links, reset-token, and read-only employee summary API', async () => {
    const { cookie } = await loginAdmin(baseUrl);

    const addRes = await fetch(`${baseUrl}/api/admin/employees`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        names: 'Varad Upadhye <varad@company.com>\nAjay Kumar',
        email: ''
      })
    });
    assert.equal(addRes.status, 201);
    const addJson = await addRes.json();
    const varad = addJson.employees.find((e) => e.nameKey === 'varadupadhye');
    assert.equal(varad.email, 'varad@company.com');
    assert.ok(varad.reportToken);
    // PIN is not auto-generated; stays empty until admin sets shared PIN
    assert.equal(varad.accessPin, '');

    // Edit Ajay's email via PUT
    const editRes = await fetch(`${baseUrl}/api/admin/employees/ajaykumar`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ email: 'ajay@company.com' })
    });
    assert.equal(editRes.status, 200);
    const editedAjay = (await editRes.json()).employee;
    assert.equal(editedAjay.email, 'ajay@company.com');

    // Public status dropdown list must NOT expose emails, report tokens, or PINs
    const active = await ctx.sessionStore.ensureActiveSession({
      lat: 28.6139,
      lng: 77.209,
      radius: 100
    });
    const tok = generateStaticQrToken(active.secret, active.id);
    const statusJson = await (
      await fetch(
        `${baseUrl}/api/attendance/status?s=${encodeURIComponent(active.id)}&t=${encodeURIComponent(tok)}&d=d1`
      )
    ).json();
    assert.deepEqual(statusJson.employees, ['Ajay Kumar', 'Varad Upadhye']);

    // Before admin sets shared PIN, unlock returns 400
    const unsetPinRes = await fetch(`${baseUrl}/api/employee-report/unlock`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: active.id,
        token: tok,
        name: 'Ajay Kumar',
        pin: '4321'
      })
    });
    assert.equal(unsetPinRes.status, 400);

    // Admin sets ONE shared 4-digit PIN for all employees
    const setSharedRes = await fetch(`${baseUrl}/api/admin/employee-pin`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ pin: '4321' })
    });
    assert.equal(setSharedRes.status, 200);
    assert.equal((await setSharedRes.json()).sharedReportPin, '4321');

    // Wrong PIN rejects (401); both Ajay and Varad unlock cleanly with the SAME shared PIN '4321'
    const wrongPinRes = await fetch(`${baseUrl}/api/employee-report/unlock`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: active.id,
        token: tok,
        name: 'Ajay Kumar',
        pin: '9999'
      })
    });
    assert.equal(wrongPinRes.status, 401);

    const ajayPinRes = await fetch(`${baseUrl}/api/employee-report/unlock`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: active.id,
        token: tok,
        name: 'Ajay Kumar',
        pin: '4321'
      })
    });
    assert.equal(ajayPinRes.status, 200);
    const unlockJson = await ajayPinRes.json();
    assert.equal(unlockJson.ok, true);
    assert.equal(unlockJson.nameKey, 'ajaykumar');
    assert.equal(unlockJson.reportToken, editedAjay.reportToken);
    assert.match(unlockJson.redirectUrl, /^report\.html\?e=ajaykumar&t=/);

    const varadPinRes = await fetch(`${baseUrl}/api/employee-report/unlock`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: active.id,
        token: tok,
        name: 'Varad Upadhye',
        pin: '4321'
      })
    });
    assert.equal(varadPinRes.status, 200);
    assert.equal((await varadPinRes.json()).reportToken, varad.reportToken);

    // Record sequential punches for Varad on 2026-12-24 (8h) and Ajay (4.5h)
    for (const [isoUtc, punchType] of [
      ['2026-12-24T04:30:00.000Z', 'in-time'],
      ['2026-12-24T07:30:00.000Z', 'lunch-out-time'],
      ['2026-12-24T08:30:00.000Z', 'lunch-in-time'],
      ['2026-12-24T13:30:00.000Z', 'out-time']
    ]) {
      await ctx.attendanceStore.appendAttendanceIfAllowed({
        name: 'Varad Upadhye',
        punchType,
        lat: 28.6139,
        lng: 77.209,
        distanceMeters: 10,
        accuracy: 10,
        deviceId: 'dev-rpt-v',
        sessionId: active.id,
        timestamp: Date.parse(isoUtc)
      });
    }
    await ctx.attendanceStore.appendAttendanceIfAllowed({
      name: 'Ajay Kumar',
      punchType: 'in-time',
      lat: 28.6139,
      lng: 77.209,
      distanceMeters: 10,
      accuracy: 10,
      deviceId: 'dev-rpt-a',
      sessionId: active.id,
      timestamp: Date.parse('2026-12-24T05:00:00.000Z')
    });

    // Invalid or coworker token is rejected
    const badReport = await fetch(
      `${baseUrl}/api/employee-report?e=varadupadhye&t=badtoken&month=2026-12`
    );
    assert.equal(badReport.status, 403);

    // Valid token returns ONLY Varad's summary & daily records (no Ajay rows)
    const goodReportRes = await fetch(
      `${baseUrl}/api/employee-report?e=varadupadhye&t=${encodeURIComponent(varad.reportToken)}&month=2026-12`
    );
    assert.equal(goodReportRes.status, 200);
    const goodReport = await goodReportRes.json();
    assert.equal(goodReport.employee.displayName, 'Varad Upadhye');
    assert.equal(goodReport.summary.totalWorkingDays, 1);
    assert.equal(goodReport.summary.leaveDays, 30);
    assert.equal(goodReport.dailyRecords.length, 1);
    assert.equal(goodReport.dailyRecords[0].employeeName, 'Varad Upadhye');

    // Resetting token invalidates old link and activates new link
    const resetRes = await fetch(
      `${baseUrl}/api/admin/employees/varadupadhye/reset-token`,
      { method: 'POST', headers: { cookie } }
    );
    assert.equal(resetRes.status, 200);
    const { reportToken: nextToken } = await resetRes.json();
    assert.notEqual(nextToken, varad.reportToken);

    const oldLinkAfterReset = await fetch(
      `${baseUrl}/api/employee-report?e=varadupadhye&t=${encodeURIComponent(varad.reportToken)}&month=2026-12`
    );
    assert.equal(oldLinkAfterReset.status, 403);

    const newLinkAfterReset = await fetch(
      `${baseUrl}/api/employee-report?e=varadupadhye&t=${encodeURIComponent(nextToken)}&month=2026-12`
    );
    assert.equal(newLinkAfterReset.status, 200);
  });

  it('supports Half Day (In & Out) mode via GET /api/attendance/status and POST /api/attendance', async () => {
    const active = await ctx.sessionStore.ensureActiveSession({
      lat: 28.6139,
      lng: 77.209,
      radius: 100
    });
    const sessionId = active.id;
    const tok = generateStaticQrToken(active.secret, active.id);
    const deviceId = 'half-day-dev-1';

    // 1. Mark In Time
    const inRes = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        token: tok,
        name: 'Half Day Worker',
        punchType: 'in-time',
        dayMode: 'half',
        deviceId,
        lat: 28.6139,
        lng: 77.209,
        accuracy: 10
      })
    });
    assert.equal(inRes.status, 201);

    // 2. Check status under mode=half vs mode=full
    const halfStatus = await (
      await fetch(
        `${baseUrl}/api/attendance/status?s=${encodeURIComponent(sessionId)}&t=${encodeURIComponent(tok)}&d=${encodeURIComponent(deviceId)}&mode=half`
      )
    ).json();
    assert.equal(halfStatus.nextType, 'out-time');

    const fullStatus = await (
      await fetch(
        `${baseUrl}/api/attendance/status?s=${encodeURIComponent(sessionId)}&t=${encodeURIComponent(tok)}&d=${encodeURIComponent(deviceId)}&mode=full`
      )
    ).json();
    assert.equal(fullStatus.nextType, 'lunch-out-time');

    // 3. Mark Out Time directly with dayMode='half'
    const outRes = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        token: tok,
        name: 'Half Day Worker',
        punchType: 'out-time',
        dayMode: 'half',
        deviceId,
        lat: 28.6139,
        lng: 77.209,
        accuracy: 10
      })
    });
    assert.equal(outRes.status, 201);

    // 4. Day is now completed; further punches (even full-day lunch-out) are blocked
    const doneStatus = await (
      await fetch(
        `${baseUrl}/api/attendance/status?s=${encodeURIComponent(sessionId)}&t=${encodeURIComponent(tok)}&d=${encodeURIComponent(deviceId)}&mode=full`
      )
    ).json();
    assert.equal(doneStatus.nextType, null);

    const extraPunch = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        token: tok,
        name: 'Half Day Worker',
        punchType: 'lunch-out-time',
        dayMode: 'full',
        deviceId,
        lat: 28.6139,
        lng: 77.209,
        accuracy: 10
      })
    });
    assert.equal(extraPunch.status, 409);
    const extraErr = await extraPunch.json();
    assert.equal(extraErr.dayCompleted, true);
  });

  it('includes registered employees with zero monthly punches in Admin Monthly Report and Excel export', async () => {
    const { cookie } = await loginAdmin(baseUrl);
    await fetch(`${baseUrl}/api/admin/holidays/sundays`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ month: '2026-12' })
    });
    const addRes = await fetch(`${baseUrl}/api/admin/employees`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ names: 'On Leave Employee' })
    });
    assert.equal(addRes.status, 201);

    const holRes = await fetch(`${baseUrl}/api/admin/holidays?month=2026-12`, {
      headers: { cookie }
    });
    assert.equal(holRes.status, 200);
    const holJson = await holRes.json();
    assert.equal(holJson.allocatedWorkingDays, 27);
    const zeroEmp = holJson.employees.find((e) => e.employeeName === 'On Leave Employee');
    assert.ok(zeroEmp);
    assert.equal(zeroEmp.fullDays, 0);
    assert.equal(zeroEmp.halfDays, 0);
    assert.equal(zeroEmp.totalWorkingDays, 0);
    assert.equal(zeroEmp.leaveDays, 27);
    assert.equal(zeroEmp.totalExtraLessFormatted, '0h 00m (0m)');

    const expRes = await fetch(`${baseUrl}/api/admin/export?month=2026-12`, {
      headers: { cookie }
    });
    assert.equal(expRes.status, 200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(await expRes.arrayBuffer()));
    const summaryWs = wb.getWorksheet('Monthly Summary');
    assert.ok(summaryWs);
    assert.equal(summaryWs.getRow(2).getCell(1).value, 'On Leave Employee');
    assert.equal(summaryWs.getRow(2).getCell(8).value, 0);
    assert.equal(summaryWs.getRow(2).getCell(10).value, 27);
    assert.equal(summaryWs.getRow(2).getCell(11).value, 0);
    assert.equal(summaryWs.getRow(2).getCell(12).value, 0);
    assert.equal(summaryWs.getRow(2).getCell(13).value, '0h 00m (0m)');
  });

  it('computes employee salaries, lunch late minutes, carry-forward across months, and exports Salary Sheet Excel', async () => {
    const { cookie } = await loginAdmin(baseUrl);

    // Add Varad Upadhye with 20,000 salary and Ajay Kumar then update Ajay salary to 20,000
    assert.equal(
      (
        await fetch(`${baseUrl}/api/admin/employees`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie },
          body: JSON.stringify({ name: 'Varad Upadhye', monthlySalary: 20000 })
        })
      ).status,
      201
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/admin/employees`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie },
          body: JSON.stringify({ name: 'Ajay Kumar' })
        })
      ).status,
      201
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/admin/employees/ajaykumar`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json', cookie },
          body: JSON.stringify({ monthlySalary: 20000 })
        })
      ).status,
      200
    );

    // Month 1 (2026-11): 30 days, 5 Sundays -> 25 allocated days (200h) => 1 Hr Rate = 100
    await fetch(`${baseUrl}/api/admin/holidays/sundays`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ month: '2026-11' })
    });

    const active = await ctx.sessionStore.ensureActiveSession({
      lat: 28.6139,
      lng: 77.209,
      radius: 100
    });

    // Varad in 2026-11: 10:00 -> 13:00 -> 14:00 -> 21:00 IST => 10h worked (+120m extra)
    for (const [isoUtc, punchType] of [
      ['2026-11-02T04:30:00.000Z', 'in-time'],
      ['2026-11-02T07:30:00.000Z', 'lunch-out-time'],
      ['2026-11-02T08:30:00.000Z', 'lunch-in-time'],
      ['2026-11-02T15:30:00.000Z', 'out-time']
    ]) {
      await ctx.attendanceStore.appendAttendanceIfAllowed({
        name: 'Varad Upadhye',
        punchType,
        lat: 28.6139,
        lng: 77.209,
        distanceMeters: 10,
        accuracy: 10,
        deviceId: 'sal-dev-v1',
        sessionId: active.id,
        timestamp: Date.parse(isoUtc)
      });
    }

    // Ajay in 2026-11: 10:00 -> 13:00 -> 14:15 (75m lunch => 15m lunch late) -> 18:45 IST => 7.5h worked (-30m less)
    for (const [isoUtc, punchType] of [
      ['2026-11-02T04:30:00.000Z', 'in-time'],
      ['2026-11-02T07:30:00.000Z', 'lunch-out-time'],
      ['2026-11-02T08:45:00.000Z', 'lunch-in-time'],
      ['2026-11-02T13:15:00.000Z', 'out-time']
    ]) {
      await ctx.attendanceStore.appendAttendanceIfAllowed({
        name: 'Ajay Kumar',
        punchType,
        lat: 28.6139,
        lng: 77.209,
        distanceMeters: 10,
        accuracy: 10,
        deviceId: 'sal-dev-a1',
        sessionId: active.id,
        timestamp: Date.parse(isoUtc)
      });
    }

    const novRes = await fetch(`${baseUrl}/api/admin/holidays?month=2026-11`, {
      headers: { cookie }
    });
    assert.equal(novRes.status, 200);
    const novData = await novRes.json();
    assert.equal(novData.allocatedWorkingDays, 25);
    const novAjay = novData.employees.find((e) => e.employeeName === 'Ajay Kumar');
    const novVarad = novData.employees.find((e) => e.employeeName === 'Varad Upadhye');
    assert.equal(novAjay.hourlyRate, 100);
    assert.equal(novAjay.lateCount, 1);
    assert.equal(novAjay.totalLateMinutes, 15);
    assert.equal(novAjay.netExtraLessMinutes, -30);
    assert.equal(novAjay.salaryDeduction, 50);
    assert.equal(novAjay.carryNextMinutes, 0);
    assert.equal(novAjay.netPayableSalary, 750);

    assert.equal(novVarad.hourlyRate, 100);
    assert.equal(novVarad.netExtraLessMinutes, 120);
    assert.equal(novVarad.salaryDeduction, 0);
    assert.equal(novVarad.carryNextMinutes, 120);
    assert.equal(novVarad.netPayableSalary, 800);

    // Month 2 (2026-12): 31 days, 6 holidays -> 25 allocated days (200h) => 1 Hr Rate = 100
    await fetch(`${baseUrl}/api/admin/holidays/sundays`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ month: '2026-12' })
    });
    await fetch(`${baseUrl}/api/admin/holidays`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ date: '2026-12-25', label: 'Christmas' })
    });
    await fetch(`${baseUrl}/api/admin/holidays`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ date: '2026-12-31', label: 'Year End' })
    });

    // Varad in 2026-12: 7.5h worked (-30m less), offset by +120m carry from Nov => Net +90m, 0 deduction
    for (const [isoUtc, punchType] of [
      ['2026-12-02T04:30:00.000Z', 'in-time'],
      ['2026-12-02T07:30:00.000Z', 'lunch-out-time'],
      ['2026-12-02T08:30:00.000Z', 'lunch-in-time'],
      ['2026-12-02T13:00:00.000Z', 'out-time']
    ]) {
      await ctx.attendanceStore.appendAttendanceIfAllowed({
        name: 'Varad Upadhye',
        punchType,
        lat: 28.6139,
        lng: 77.209,
        distanceMeters: 10,
        accuracy: 10,
        deviceId: 'sal-dev-v2',
        sessionId: active.id,
        timestamp: Date.parse(isoUtc)
      });
    }

    const decRes = await fetch(`${baseUrl}/api/admin/holidays?month=2026-12`, {
      headers: { cookie }
    });
    const decData = await decRes.json();
    const decVarad = decData.employees.find((e) => e.employeeName === 'Varad Upadhye');
    assert.equal(decVarad.prevCarryMinutes, 120);
    assert.equal(decVarad.totalExtraLessMinutes, -30);
    assert.equal(decVarad.netExtraLessMinutes, 90);
    assert.equal(decVarad.salaryDeduction, 0);
    assert.equal(decVarad.carryNextMinutes, 90);
    assert.equal(decVarad.netPayableSalary, 800);

    const expRes = await fetch(`${baseUrl}/api/admin/export?month=2026-12`, {
      headers: { cookie }
    });
    assert.equal(expRes.status, 200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(await expRes.arrayBuffer()));
    const salaryWs = wb.getWorksheet('Salary Sheet');
    assert.ok(salaryWs);
    // Row 2 = Ajay Kumar (0 worked in Dec), Row 3 = Varad Upadhye
    assert.equal(salaryWs.getRow(3).getCell(1).value, 'Varad Upadhye');
    assert.equal(salaryWs.getRow(3).getCell(2).value, 20000);
    assert.equal(salaryWs.getRow(3).getCell(5).value, '7h 30m');
    assert.equal(salaryWs.getRow(3).getCell(6).value, 100);
    assert.equal(salaryWs.getRow(3).getCell(7).value, '+2h 00m (+120m)');
    assert.equal(salaryWs.getRow(3).getCell(9).value, '+1h 30m (+90m)');
    assert.equal(salaryWs.getRow(3).getCell(12).value, 0);
    assert.equal(salaryWs.getRow(3).getCell(13).value, 800);
  });

  it('allows employees to submit a short query and lets admin view, resolve, and delete queries', async () => {
    const { cookie } = await loginAdmin(baseUrl);
    await fetch(`${baseUrl}/api/admin/employees`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name: 'Varad Upadhye' })
    });

    const active = await ctx.sessionStore.ensureActiveSession({
      lat: 28.6139,
      lng: 77.209,
      radius: 100
    });
    const tok = generateStaticQrToken(active.secret, active.id);

    // Invalid short message rejected
    const tooShort = await fetch(`${baseUrl}/api/queries`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: active.id,
        token: tok,
        name: 'Varad Upadhye',
        message: 'hi'
      })
    });
    assert.equal(tooShort.status, 400);

    // Non-allowlisted employee rejected
    const unknownEmp = await fetch(`${baseUrl}/api/queries`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: active.id,
        token: tok,
        name: 'Stranger Person',
        message: 'GPS not working properly'
      })
    });
    assert.equal(unknownEmp.status, 403);

    // Valid employee query created (even matching ignore-case/spaces)
    const okRes = await fetch(`${baseUrl}/api/queries`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: active.id,
        token: tok,
        name: 'varadupadhye',
        deviceId: 'dev-q1',
        message: 'Forgot Out Time punch yesterday at 6:30 PM'
      })
    });
    assert.equal(okRes.status, 201);
    const created = await okRes.json();
    assert.equal(created.query.employeeName, 'Varad Upadhye');
    assert.equal(created.query.status, 'pending');

    // Admin fetches queries
    const listRes = await fetch(`${baseUrl}/api/admin/queries`, { headers: { cookie } });
    assert.equal(listRes.status, 200);
    const listed = await listRes.json();
    assert.equal(listed.pendingCount, 1);
    assert.equal(listed.queries.length, 1);
    assert.equal(listed.queries[0].message, 'Forgot Out Time punch yesterday at 6:30 PM');

    // Admin resolves query
    const resResolve = await fetch(`${baseUrl}/api/admin/queries/${created.query.id}/resolve`, {
      method: 'POST',
      headers: { cookie }
    });
    assert.equal(resResolve.status, 200);

    const afterResolve = await (await fetch(`${baseUrl}/api/admin/queries`, { headers: { cookie } })).json();
    assert.equal(afterResolve.pendingCount, 0);
    assert.equal(afterResolve.queries[0].status, 'resolved');

    // Admin deletes query
    const resDel = await fetch(`${baseUrl}/api/admin/queries/${created.query.id}`, {
      method: 'DELETE',
      headers: { cookie }
    });
    assert.equal(resDel.status, 200);
    const afterDel = await (await fetch(`${baseUrl}/api/admin/queries`, { headers: { cookie } })).json();
    assert.equal(afterDel.queries.length, 0);
  });

  it('simulates full 2 months (Nov + Dec) with all edge cases, Extra/Less, carry-forward, salary deduction, and Salary Sheet Excel', async () => {
    const { cookie } = await loginAdmin(baseUrl);

    // 1. Configure all 4 employees with different salaries
    const employeesToAdd = [
      { name: 'Aarav Sharma', monthlySalary: 24000 }, // 120/hr on 200h
      { name: 'Priya Nair', monthlySalary: 20000 },   // 100/hr on 200h
      { name: 'Rohan Verma', monthlySalary: 15000 },  // 75/hr on 200h
      { name: 'Zero Attendance', monthlySalary: 18000 } // 90/hr on 200h
    ];
    for (const emp of employeesToAdd) {
      const addRes = await fetch(`${baseUrl}/api/admin/employees`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify(emp)
      });
      assert.equal(addRes.status, 201);
    }

    // 2. Mark holidays for BOTH months -> both months have 25 allocated days (200h)
    // Nov 2026: 30 days - 5 Sundays (1, 8, 15, 22, 29) = 25 allocated days
    await fetch(`${baseUrl}/api/admin/holidays/sundays`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ month: '2026-11' })
    });
    // Dec 2026: 31 days - 4 Sundays (6, 13, 20, 27) - 2 Holidays (25, 31) = 25 allocated days
    await fetch(`${baseUrl}/api/admin/holidays/sundays`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ month: '2026-12' })
    });
    for (const [date, label] of [
      ['2026-12-25', 'Christmas'],
      ['2026-12-31', 'Year End']
    ]) {
      await fetch(`${baseUrl}/api/admin/holidays`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ date, label })
      });
    }

    const active = await ctx.sessionStore.ensureActiveSession({
      lat: 28.6139,
      lng: 77.209,
      radius: 100
    });

    async function punchDay(name, dateStr, devKey, punches) {
      for (const [punchType, hhmm, dayMode] of punches) {
        const res = await ctx.attendanceStore.appendAttendanceIfAllowed({
          name,
          punchType,
          dayMode: dayMode || 'full',
          lat: 28.6139,
          lng: 77.209,
          distanceMeters: 8,
          accuracy: 10,
          deviceId: devKey,
          sessionId: active.id,
          timestamp: Date.parse(`${dateStr}T${hhmm}:00+05:30`)
        });
        assert.ok(res.row, `${name} ${dateStr} ${punchType}`);
        assert.equal(Boolean(res.duplicateType), false, `${name} ${dateStr} ${punchType}`);
        assert.equal(Boolean(res.duplicateName), false, `${name} ${dateStr} ${punchType}`);
        assert.equal(Boolean(res.dayCompleted), false, `${name} ${dateStr} ${punchType}`);
      }
    }

    const novHolidays = new Set(['2026-11-01', '2026-11-08', '2026-11-15', '2026-11-22', '2026-11-29']);
    const novWorkDates = [];
    for (let d = 1; d <= 30; d += 1) {
      const ds = `2026-11-${String(d).padStart(2, '0')}`;
      if (!novHolidays.has(ds)) novWorkDates.push(ds);
    }
    assert.equal(novWorkDates.length, 25);

    const decHolidays = new Set([
      '2026-12-06',
      '2026-12-13',
      '2026-12-20',
      '2026-12-25',
      '2026-12-27',
      '2026-12-31'
    ]);
    const decWorkDates = [];
    for (let d = 1; d <= 31; d += 1) {
      const ds = `2026-12-${String(d).padStart(2, '0')}`;
      if (!decHolidays.has(ds)) decWorkDates.push(ds);
    }
    assert.equal(decWorkDates.length, 25);

    // --- MONTH 1 (2026-11) DATA ---
    // Aarav: 24 days x 8h (exact) + 1 day x 10h (+120m extra) => Net +120m carried to Dec, Rs 24,000 payable
    for (let i = 0; i < novWorkDates.length; i += 1) {
      const outTime = i === 0 ? '21:00' : '19:00';
      await punchDay('Aarav Sharma', novWorkDates[i], 'm-aarav', [
        ['in-time', '10:00'],
        ['lunch-out-time', '13:00'],
        ['lunch-in-time', '14:00'],
        ['out-time', outTime]
      ]);
    }

    // Priya:
    // Day 0: 10:15 -> 13:00 -> 13:30 (early clamp to 14:00) -> 19:15 = 8h00m Full Day, 15m morning late, 0 extra
    await punchDay('Priya Nair', novWorkDates[0], 'm-priya', [
      ['in-time', '10:15'],
      ['lunch-out-time', '13:00'],
      ['lunch-in-time', '13:30'],
      ['out-time', '19:15']
    ]);
    // Day 1: 10:00 -> 13:00 -> 14:20 (80m lunch -> 20m lunch late) -> 19:00 = 7h40m Full Day, -20m less
    await punchDay('Priya Nair', novWorkDates[1], 'm-priya', [
      ['in-time', '10:00'],
      ['lunch-out-time', '13:00'],
      ['lunch-in-time', '14:20'],
      ['out-time', '19:00']
    ]);
    // Day 2: 10:10 -> 13:00 -> 14:15 -> 18:45 = 7h20m (<7h30m) Incomplete Day (0 day credit, 0 extra/less), 10+15=25m late
    await punchDay('Priya Nair', novWorkDates[2], 'm-priya', [
      ['in-time', '10:10'],
      ['lunch-out-time', '13:00'],
      ['lunch-in-time', '14:15'],
      ['out-time', '18:45']
    ]);
    // Day 3: Afternoon Half Day 14:00 -> 18:30 (half mode) = 4h30m Half Day, 0 late (2pm+ cutoff), +30m extra
    await punchDay('Priya Nair', novWorkDates[3], 'm-priya', [
      ['in-time', '14:00', 'half'],
      ['out-time', '18:30', 'half']
    ]);
    // Days 4..23 (20 days): 8h exact; Day 24: Leave
    for (let i = 4; i < 24; i += 1) {
      await punchDay('Priya Nair', novWorkDates[i], 'm-priya', [
        ['in-time', '10:00'],
        ['lunch-out-time', '13:00'],
        ['lunch-in-time', '14:00'],
        ['out-time', '19:00']
      ]);
    }

    // Rohan: 1 Morning Half Day (4h00m exact, 0 extra)
    await punchDay('Rohan Verma', novWorkDates[0], 'm-rohan', [
      ['in-time', '10:00', 'half'],
      ['out-time', '14:00', 'half']
    ]);

    // Verify Month 1 API & Carry-Forward Save
    const novRes = await fetch(`${baseUrl}/api/admin/holidays?month=2026-11`, {
      headers: { cookie }
    });
    assert.equal(novRes.status, 200);
    const novData = await novRes.json();
    assert.equal(novData.allocatedWorkingDays, 25);
    assert.equal(novData.allocatedWorkingHours, 200);
    assert.equal(novData.employees.length, 4);

    const byNov = new Map(novData.employees.map((e) => [e.employeeName, e]));
    assert.equal(byNov.get('Aarav Sharma').totalWorkingDays, 25);
    assert.equal(byNov.get('Aarav Sharma').leaveDays, 0);
    assert.equal(byNov.get('Aarav Sharma').totalWorkingHoursFormatted, '202h 00m');
    assert.equal(byNov.get('Aarav Sharma').hourlyRate, 120);
    assert.equal(byNov.get('Aarav Sharma').netExtraLessMinutes, 120);
    assert.equal(byNov.get('Aarav Sharma').extraLessAmount, 240);
    assert.equal(byNov.get('Aarav Sharma').salaryDeduction, 0);
    assert.equal(byNov.get('Aarav Sharma').carryNextMinutes, 120);
    assert.equal(byNov.get('Aarav Sharma').netPayableSalary, 24000);

    assert.equal(byNov.get('Priya Nair').fullDays, 22);
    assert.equal(byNov.get('Priya Nair').halfDays, 1);
    assert.equal(byNov.get('Priya Nair').incompleteDays, 1);
    assert.equal(byNov.get('Priya Nair').totalWorkingDays, 22.5);
    assert.equal(byNov.get('Priya Nair').leaveDays, 2.5);
    assert.equal(byNov.get('Priya Nair').lateCount, 3);
    assert.equal(byNov.get('Priya Nair').totalLateMinutes, 60);
    assert.equal(byNov.get('Priya Nair').netExtraLessMinutes, 10);
    assert.equal(byNov.get('Priya Nair').salaryDeduction, 0);
    assert.equal(byNov.get('Priya Nair').carryNextMinutes, 10);
    assert.equal(byNov.get('Priya Nair').netPayableSalary, 18000);

    assert.equal(byNov.get('Rohan Verma').totalWorkingDays, 0.5);
    assert.equal(byNov.get('Rohan Verma').leaveDays, 24.5);
    assert.equal(byNov.get('Rohan Verma').hourlyRate, 75);
    assert.equal(byNov.get('Rohan Verma').netPayableSalary, 300);

    assert.equal(byNov.get('Zero Attendance').totalWorkingDays, 0);
    assert.equal(byNov.get('Zero Attendance').leaveDays, 25);
    assert.equal(byNov.get('Zero Attendance').netPayableSalary, 0);

    // --- MONTH 2 (2026-12) DATA ---
    // Aarav: 22 days x 8h + 2 days x 7.5h (-60m) + 1 Half Day x 4.5h (+30m) = -30m current
    // Combined with +120m Nov carry => Net +90m, Deduction = 0, Base = 24.5 * 8 * 120 = 23,520
    for (let i = 0; i < 22; i += 1) {
      await punchDay('Aarav Sharma', decWorkDates[i], 'm-aarav', [
        ['in-time', '10:00'],
        ['lunch-out-time', '13:00'],
        ['lunch-in-time', '14:00'],
        ['out-time', '19:00']
      ]);
    }
    for (const ds of [decWorkDates[22], decWorkDates[23]]) {
      await punchDay('Aarav Sharma', ds, 'm-aarav', [
        ['in-time', '10:00'],
        ['lunch-out-time', '13:00'],
        ['lunch-in-time', '14:00'],
        ['out-time', '18:30']
      ]);
    }
    await punchDay('Aarav Sharma', decWorkDates[24], 'm-aarav', [
      ['in-time', '10:00', 'half'],
      ['out-time', '14:30', 'half']
    ]);

    // Priya: All 25 days short by -30m (7h30m each) => -750m current + 10m Nov carry = -740m net
    // Deduction = 740/60 * 100 = 1233.33, Payable = 20000 - 1233.33 = 18766.67, CarryNext = 0
    for (let i = 0; i < decWorkDates.length; i += 1) {
      await punchDay('Priya Nair', decWorkDates[i], 'm-priya', [
        ['in-time', '10:00'],
        ['lunch-out-time', '13:00'],
        ['lunch-in-time', '14:00'],
        ['out-time', '18:30']
      ]);
    }

    // Rohan: 1 Full Day short by -30m => Base 600, Deduction = 37.50, Payable = 562.50 + raises query
    await punchDay('Rohan Verma', decWorkDates[0], 'm-rohan', [
      ['in-time', '10:00'],
      ['lunch-out-time', '13:00'],
      ['lunch-in-time', '14:00'],
      ['out-time', '18:30']
    ]);
    const tok = generateStaticQrToken(active.secret, active.id);
    const qRes = await fetch(`${baseUrl}/api/queries`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: active.id,
        token: tok,
        name: 'Rohan Verma',
        message: 'Check my December deduction calculation'
      })
    });
    assert.equal(qRes.status, 201);

    // Verify Month 2 API & Salary Sheet Excel
    const decRes = await fetch(`${baseUrl}/api/admin/holidays?month=2026-12`, {
      headers: { cookie }
    });
    assert.equal(decRes.status, 200);
    const decData = await decRes.json();
    const byDec = new Map(decData.employees.map((e) => [e.employeeName, e]));

    assert.equal(byDec.get('Aarav Sharma').totalWorkingDays, 24.5);
    assert.equal(byDec.get('Aarav Sharma').totalWorkingHoursFormatted, '195h 30m');
    assert.equal(byDec.get('Aarav Sharma').prevCarryMinutes, 120);
    assert.equal(byDec.get('Aarav Sharma').totalExtraLessMinutes, -30);
    assert.equal(byDec.get('Aarav Sharma').netExtraLessMinutes, 90);
    assert.equal(byDec.get('Aarav Sharma').salaryDeduction, 0);
    assert.equal(byDec.get('Aarav Sharma').carryNextMinutes, 90);
    assert.equal(byDec.get('Aarav Sharma').netPayableSalary, 23520);

    assert.equal(byDec.get('Priya Nair').totalWorkingDays, 25);
    assert.equal(byDec.get('Priya Nair').leaveDays, 0);
    assert.equal(byDec.get('Priya Nair').totalWorkingHoursFormatted, '187h 30m');
    assert.equal(byDec.get('Priya Nair').prevCarryMinutes, 10);
    assert.equal(byDec.get('Priya Nair').totalExtraLessMinutes, -750);
    assert.equal(byDec.get('Priya Nair').netExtraLessMinutes, -740);
    assert.equal(byDec.get('Priya Nair').extraLessAmount, -1233.33);
    assert.equal(byDec.get('Priya Nair').salaryDeduction, 1233.33);
    assert.equal(byDec.get('Priya Nair').carryNextMinutes, 0);
    assert.equal(byDec.get('Priya Nair').netPayableSalary, 18766.67);

    assert.equal(byDec.get('Rohan Verma').totalWorkingDays, 1);
    assert.equal(byDec.get('Rohan Verma').salaryDeduction, 37.5);
    assert.equal(byDec.get('Rohan Verma').netPayableSalary, 562.5);

    assert.equal(byDec.get('Zero Attendance').totalWorkingDays, 0);
    assert.equal(byDec.get('Zero Attendance').leaveDays, 25);
    assert.equal(byDec.get('Zero Attendance').netPayableSalary, 0);

    // Export Month 2 Excel and inspect all worksheets
    const expRes = await fetch(`${baseUrl}/api/admin/export?month=2026-12`, {
      headers: { cookie }
    });
    assert.equal(expRes.status, 200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(await expRes.arrayBuffer()));
    const salaryWs = wb.getWorksheet('Salary Sheet');
    const summaryWs = wb.getWorksheet('Monthly Summary');
    const dailyWs = wb.getWorksheet('Daily Log');
    assert.ok(salaryWs);
    assert.ok(summaryWs);
    assert.ok(dailyWs);
    assert.equal(salaryWs.rowCount, 5); // header + 4 employees
    // Alphabetical order: Aarav Sharma (2), Priya Nair (3), Rohan Verma (4), Zero Attendance (5)
    assert.equal(salaryWs.getRow(2).getCell(1).value, 'Aarav Sharma');
    assert.equal(salaryWs.getRow(2).getCell(9).value, '+1h 30m (+90m)');
    assert.equal(salaryWs.getRow(2).getCell(13).value, 23520);

    assert.equal(salaryWs.getRow(3).getCell(1).value, 'Priya Nair');
    assert.equal(salaryWs.getRow(3).getCell(7).value, '+0h 10m (+10m)');
    assert.equal(salaryWs.getRow(3).getCell(8).value, '-12h 30m (-750m)');
    assert.equal(salaryWs.getRow(3).getCell(9).value, '-12h 20m (-740m)');
    assert.equal(salaryWs.getRow(3).getCell(12).value, 1233.33);
    assert.equal(salaryWs.getRow(3).getCell(13).value, 18766.67);

    assert.equal(salaryWs.getRow(4).getCell(1).value, 'Rohan Verma');
    assert.equal(salaryWs.getRow(4).getCell(12).value, 37.5);
    assert.equal(salaryWs.getRow(4).getCell(13).value, 562.5);

    assert.equal(salaryWs.getRow(5).getCell(1).value, 'Zero Attendance');
    assert.equal(salaryWs.getRow(5).getCell(5).value, '0h 00m');
    assert.equal(salaryWs.getRow(5).getCell(13).value, 0);

    // Verify Admin Query count in Dashboard
    const adminQueries = await (await fetch(`${baseUrl}/api/admin/queries`, { headers: { cookie } })).json();
    assert.equal(adminQueries.pendingCount, 1);
    assert.equal(adminQueries.queries[0].employeeName, 'Rohan Verma');
  });
});
