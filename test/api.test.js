'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const ExcelJS = require('exceljs');

const { parseConfig } = require('../src/config');
const { createSessionStore } = require('../src/sessions');
const { createAttendanceStore } = require('../src/attendance');
const { createApp } = require('../src/routes');
const { generateQrToken, getSlot } = require('../src/token');
const { createMockSupabase } = require('./helpers/mockSupabase');

function createTestContext(overrides = {}) {
  const config = parseConfig({
    ADMIN_PASSWORD: 'admin-test-password',
    APP_SECRET: 'super-secret-signing-key-for-tests',
    SUPABASE_URL: 'https://test-project.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
    COMPANY_LAT: '28.6139',
    COMPANY_LNG: '77.2090',
    RADIUS_METERS: '100',
    SESSION_MINUTES: '20',
    QR_ROTATE_SECONDS: '30',
    MAX_ACCURACY_METERS: '100',
    TIMEZONE: 'Asia/Kolkata',
    ...overrides
  });

  const { supabase } = createMockSupabase(config);
  const sessionStore = createSessionStore(supabase);
  const attendanceStore = createAttendanceStore(supabase, config.timezone);

  return {
    config,
    sessionStore,
    attendanceStore,
    async start(appOptions = {}) {
      await Promise.all([sessionStore.init(), attendanceStore.init()]);
      const app = createApp(config, { sessionStore, attendanceStore }, appOptions);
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

describe('QR and attendance API (Supabase-backed)', () => {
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

  it('GET /api/qr returns {open:false} when closed and QR without secrets when open', async () => {
    const closedRes = await fetch(`${baseUrl}/api/qr`);
    assert.equal(closedRes.status, 200);
    assert.equal(closedRes.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await closedRes.json(), { open: false });

    const { cookie } = await loginAdmin(baseUrl);
    const startRes = await fetch(`${baseUrl}/api/admin/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ minutes: 20 })
    });
    assert.equal(startRes.status, 201);

    const openRes = await fetch(`${baseUrl}/api/qr`);
    assert.equal(openRes.status, 200);
    assert.equal(openRes.headers.get('cache-control'), 'no-store');
    const body = await openRes.json();

    assert.equal(body.open, true);
    assert.ok(body.qrDataUrl.startsWith('data:image/png;base64,'));
    assert.equal(typeof body.secondsLeft, 'number');
    assert.ok(body.secondsLeft > 0);
    assert.ok(body.sessionEndsAt);

    const active = await ctx.sessionStore.getActiveSession();
    const currentTok = generateQrToken(
      active.secret,
      active.id,
      getSlot(Math.floor(Date.now() / 1000), 30)
    );
    const serialized = JSON.stringify(body);
    assert.equal(serialized.includes(active.secret), false);
    assert.equal(serialized.includes(ctx.config.appSecret), false);
    assert.equal(serialized.includes(currentTok), false);
    assert.equal('token' in body, false);
    assert.equal('secret' in body, false);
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

    // Rule 2: session missing or closed
    res = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'nonexistent',
        token: 'bad',
        name: "Ángel O'Connor-Smith"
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
    const validToken = generateQrToken(
      session.secret,
      session.id,
      getSlot(Math.floor(Date.now() / 1000), 30)
    );

    // Rule 3: invalid token
    res = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        token: '0000000000000000',
        name: 'Aarav Sharma',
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
        deviceId: 'dev-1',
        lat: 28.616,
        lng: 77.209,
        accuracy: 15
      })
    });
    assert.equal(res.status, 403);
    assert.match((await res.json()).error, /^You are \d+ m away; you must be within 100 m$/);

    // Valid submission succeeds (201) and sets signed httpOnly SameSite=Strict cookie
    res = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        token: validToken,
        name: 'आरव शर्मा',
        deviceId: 'dev-1',
        lat: 28.614,
        lng: 77.209,
        accuracy: 12
      })
    });
    assert.equal(res.status, 201);
    const setCookie = res.headers.get('set-cookie') || '';
    assert.match(setCookie.toLowerCase(), /httponly/);
    assert.match(setCookie.toLowerCase(), /samesite=strict/);
    const deviceCookie = setCookie.split(';')[0];

    // Rule 7a: same deviceId without cookie -> 409 (via Postgres unique constraint 23505)
    res = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        token: validToken,
        name: 'Someone Else',
        deviceId: 'dev-1',
        lat: 28.614,
        lng: 77.209,
        accuracy: 12
      })
    });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error, 'Attendance already marked today from this device');

    // Rule 7b: new deviceId WITH cookie -> 409
    res = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: deviceCookie },
      body: JSON.stringify({
        sessionId: session.id,
        token: validToken,
        name: 'Someone Else',
        deviceId: 'brand-new-device-id',
        lat: 28.614,
        lng: 77.209,
        accuracy: 12
      })
    });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error, 'Attendance already marked today from this device');

    // Closed early session rejects submissions
    await ctx.sessionStore.endSession(session.id);
    res = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        token: validToken,
        name: 'Another Person',
        deviceId: 'dev-2',
        lat: 28.614,
        lng: 77.209,
        accuracy: 12
      })
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'Session is closed');
  });

  it('handles admin auth, single active session, attendance table, and Excel export', async () => {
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

    const s1 = await fetch(`${baseUrl}/api/admin/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ minutes: 15, lat: 28.6139, lng: 77.209, radius: 100 })
    });
    assert.equal(s1.status, 201);
    const s1Data = await s1.json();

    // Only one active session allowed at a time
    const s2 = await fetch(`${baseUrl}/api/admin/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ minutes: 15, lat: 28.6139, lng: 77.209, radius: 100 })
    });
    assert.equal(s2.status, 409);

    const active = await ctx.sessionStore.getActiveSession();
    const tok = generateQrToken(active.secret, active.id, getSlot(Math.floor(Date.now() / 1000), 30));

    await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: active.id,
        token: tok,
        name: '-Formula Name',
        deviceId: 'dev-export-1',
        lat: 28.6139,
        lng: 77.209,
        accuracy: 10
      })
    });

    const listRes = await fetch(`${baseUrl}/api/admin/attendance`, { headers: { cookie } });
    assert.equal(listRes.status, 200);
    const { rows } = await listRes.json();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].name, "'-Formula Name");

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
    assert.equal(ws.rowCount, 2);
    assert.equal(ws.getRow(2).getCell(3).value, "'-Formula Name");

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

    const endRes = await fetch(`${baseUrl}/api/admin/sessions/${s1Data.id}/end`, {
      method: 'POST',
      headers: { cookie }
    });
    assert.equal(endRes.status, 200);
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
});
