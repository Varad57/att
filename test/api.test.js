'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const ExcelJS = require('exceljs');

const { parseConfig } = require('../src/config');
const { createSessionStore } = require('../src/sessions');
const { createEmployeeStore } = require('../src/employees');
const { createAttendanceStore } = require('../src/attendance');
const { createApp } = require('../src/routes');
const { generateQrToken, getSlot } = require('../src/token');
const { createMockSupabase } = require('./helpers/mockSupabase');
const { createVirtualPasskey } = require('./helpers/virtualPasskey');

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
  const employeeStore = createEmployeeStore(supabase);
  const attendanceStore = createAttendanceStore(supabase, config.timezone);

  return {
    config,
    sessionStore,
    employeeStore,
    attendanceStore,
    async start(appOptions = {}) {
      await Promise.all([sessionStore.init(), employeeStore.init(), attendanceStore.init()]);
      const app = createApp(
        config,
        { sessionStore, employeeStore, attendanceStore },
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

async function registerEmployeePasskey(baseUrl, adminCookie, name) {
  const createRes = await fetch(`${baseUrl}/api/admin/employees`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: adminCookie },
    body: JSON.stringify({ name })
  });
  assert.equal(createRes.status, 201);
  const { employee, registrationUrl } = await createRes.json();
  const regToken = new URL(registrationUrl).searchParams.get('t');

  const optRes = await fetch(`${baseUrl}/api/webauthn/register/options`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: regToken })
  });
  assert.equal(optRes.status, 200);
  const options = await optRes.json();
  const regCookie = (optRes.headers.get('set-cookie') || '').split(';')[0];

  const passkey = createVirtualPasskey();
  const parsedBase = new URL(baseUrl);
  const credential = passkey.createRegistrationResponse({
    challenge: options.challenge,
    rpId: parsedBase.hostname,
    origin: parsedBase.origin
  });

  const verifyRes = await fetch(`${baseUrl}/api/webauthn/register/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: regCookie },
    body: JSON.stringify({ token: regToken, credential })
  });
  assert.equal(verifyRes.status, 200);

  return { employee, regToken, passkey };
}

async function getAuthAssertion(baseUrl, sessionId, token, passkey, userId) {
  const optRes = await fetch(`${baseUrl}/api/webauthn/auth/options`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, token })
  });
  assert.equal(optRes.status, 200);
  const options = await optRes.json();
  const authCookie = (optRes.headers.get('set-cookie') || '').split(';')[0];
  const parsedBase = new URL(baseUrl);

  const assertion = passkey.createAuthenticationResponse({
    challenge: options.challenge,
    rpId: parsedBase.hostname,
    origin: parsedBase.origin,
    userId
  });
  return { assertion, authCookie };
}

describe('QR and Passkey attendance API (Supabase-backed)', () => {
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
      assert.deepEqual(await closedRes.json(), { open: false });
    } finally {
      await new Promise((resolve) => startedNoCoords.server.close(resolve));
    }

    const openRes = await fetch(`${baseUrl}/api/qr?p=lunch-out-time`);
    assert.equal(openRes.status, 200);
    assert.equal(openRes.headers.get('cache-control'), 'no-store');
    const body = await openRes.json();

    assert.equal(body.open, true);
    assert.equal(body.alwaysOpen, true);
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

  it('enforces one-time registration link, Passkey verification, validation rules, and blocks Incognito duplicates', async () => {
    const { cookie: adminCookie } = await loginAdmin(baseUrl);
    const { employee, regToken, passkey } = await registerEmployeePasskey(
      baseUrl,
      adminCookie,
      'आरव शर्मा'
    );

    // One-time registration link cannot be reused
    const reuseInfo = await fetch(`${baseUrl}/api/register/info?t=${encodeURIComponent(regToken)}`);
    assert.equal(reuseInfo.status, 404);

    // Closed session rejects attendance
    let res = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'nonexistent',
        token: 'bad',
        punchType: 'in-time'
      })
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'Session is closed');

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

    // Invalid QR token rejected
    res = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        token: '0000000000000000',
        punchType: 'in-time'
      })
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'QR expired, please scan again');

    // Invalid punchType rejected
    res = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        token: validToken,
        punchType: 'invalid-type'
      })
    });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /in-time/);

    // Missing biometric prompt / cookie rejected
    res = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        token: validToken,
        punchType: 'in-time'
      })
    });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /Biometric/);

    // Unregistered passkey rejected
    const roguePasskey = createVirtualPasskey();
    {
      const { assertion, authCookie } = await getAuthAssertion(
        baseUrl,
        session.id,
        validToken,
        roguePasskey,
        'rogue'
      );
      res = await fetch(`${baseUrl}/api/attendance`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: authCookie },
        body: JSON.stringify({
          sessionId: session.id,
          token: validToken,
          punchType: 'in-time',
          assertion,
          lat: 28.6139,
          lng: 77.209,
          accuracy: 10
        })
      });
      assert.equal(res.status, 401);
      assert.match((await res.json()).error, /Unrecognized passkey/);
    }

    // Invalid coords rejected
    {
      const { assertion, authCookie } = await getAuthAssertion(
        baseUrl,
        session.id,
        validToken,
        passkey,
        employee.id
      );
      res = await fetch(`${baseUrl}/api/attendance`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: authCookie },
        body: JSON.stringify({
          sessionId: session.id,
          token: validToken,
          punchType: 'in-time',
          assertion,
          lat: 95,
          lng: 77.209,
          accuracy: 10
        })
      });
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /coordinates/i);
    }

    // Accuracy > MAX_ACCURACY_METERS rejected
    {
      const { assertion, authCookie } = await getAuthAssertion(
        baseUrl,
        session.id,
        validToken,
        passkey,
        employee.id
      );
      res = await fetch(`${baseUrl}/api/attendance`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: authCookie },
        body: JSON.stringify({
          sessionId: session.id,
          token: validToken,
          punchType: 'in-time',
          assertion,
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
    }

    // Outside radius -> 403
    {
      const { assertion, authCookie } = await getAuthAssertion(
        baseUrl,
        session.id,
        validToken,
        passkey,
        employee.id
      );
      res = await fetch(`${baseUrl}/api/attendance`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: authCookie },
        body: JSON.stringify({
          sessionId: session.id,
          token: validToken,
          punchType: 'in-time',
          assertion,
          lat: 28.616,
          lng: 77.209,
          accuracy: 15
        })
      });
      assert.equal(res.status, 403);
      assert.match((await res.json()).error, /^You are \d+ m away; you must be within 100 m$/);
    }

    // All 4 punch types succeed once per day, identified automatically from Passkey
    for (const punchType of ['in-time', 'lunch-out-time', 'lunch-in-time', 'out-time']) {
      const { assertion, authCookie } = await getAuthAssertion(
        baseUrl,
        session.id,
        validToken,
        passkey,
        employee.id
      );
      res = await fetch(`${baseUrl}/api/attendance`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: authCookie },
        body: JSON.stringify({
          sessionId: session.id,
          token: validToken,
          punchType,
          assertion,
          lat: 28.614,
          lng: 77.209,
          accuracy: 12
        })
      });
      assert.equal(res.status, 201);
      const body = await res.json();
      assert.equal(body.row.name, 'आरव शर्मा');
      assert.equal(body.row.punchType, punchType);
    }

    // Incognito / second browser replay with NO prior device cookie -> STILL blocked 409!
    {
      const { assertion, authCookie } = await getAuthAssertion(
        baseUrl,
        session.id,
        validToken,
        passkey,
        employee.id
      );
      res = await fetch(`${baseUrl}/api/attendance`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: authCookie },
        body: JSON.stringify({
          sessionId: session.id,
          token: validToken,
          punchType: 'in-time',
          assertion,
          lat: 28.614,
          lng: 77.209,
          accuracy: 12
        })
      });
      assert.equal(res.status, 409);
      assert.equal(
        (await res.json()).error,
        'In Time attendance already marked today for आरव शर्मा'
      );
    }

    // Closed early session rejects submissions
    await ctx.sessionStore.endSession(session.id);
    res = await fetch(`${baseUrl}/api/attendance`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        token: validToken,
        punchType: 'in-time'
      })
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'Session is closed');
  });

  it('handles admin auth, employee reset-link, location settings, filtered table, and Excel export', async () => {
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

    const emp1 = await registerEmployeePasskey(baseUrl, cookie, '-Formula Name');
    const emp2 = await registerEmployeePasskey(baseUrl, cookie, 'In User');

    const empListRes = await fetch(`${baseUrl}/api/admin/employees`, { headers: { cookie } });
    assert.equal(empListRes.status, 200);
    const { employees } = await empListRes.json();
    assert.equal(employees.length, 2);
    assert.equal(employees[0].registered, true);

    const settingsRes = await fetch(`${baseUrl}/api/admin/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ lat: 15.3597, lng: 75.1361, radius: 150 })
    });
    assert.equal(settingsRes.status, 200);

    const active = await ctx.sessionStore.getActiveSession();
    const tok = generateQrToken(active.secret, active.id, getSlot(Math.floor(Date.now() / 1000), 30));

    // Old coordinates rejected against updated geofence
    {
      const { assertion, authCookie } = await getAuthAssertion(
        baseUrl,
        active.id,
        tok,
        emp1.passkey,
        emp1.employee.id
      );
      const oldLocRes = await fetch(`${baseUrl}/api/attendance`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: authCookie },
        body: JSON.stringify({
          sessionId: active.id,
          token: tok,
          punchType: 'in-time',
          assertion,
          lat: 28.6139,
          lng: 77.209,
          accuracy: 10
        })
      });
      assert.equal(oldLocRes.status, 403);
    }

    // Valid check-ins for emp1 (lunch-out-time) and emp2 (in-time)
    {
      const { assertion, authCookie } = await getAuthAssertion(
        baseUrl,
        active.id,
        tok,
        emp1.passkey,
        emp1.employee.id
      );
      const r1 = await fetch(`${baseUrl}/api/attendance`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: authCookie },
        body: JSON.stringify({
          sessionId: active.id,
          token: tok,
          punchType: 'lunch-out-time',
          assertion,
          lat: 15.3597,
          lng: 75.1361,
          accuracy: 10
        })
      });
      assert.equal(r1.status, 201);
    }
    {
      const { assertion, authCookie } = await getAuthAssertion(
        baseUrl,
        active.id,
        tok,
        emp2.passkey,
        emp2.employee.id
      );
      const r2 = await fetch(`${baseUrl}/api/attendance`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: authCookie },
        body: JSON.stringify({
          sessionId: active.id,
          token: tok,
          punchType: 'in-time',
          assertion,
          lat: 15.3597,
          lng: 75.1361,
          accuracy: 10
        })
      });
      assert.equal(r2.status, 201);
    }

    const listRes = await fetch(`${baseUrl}/api/admin/attendance`, { headers: { cookie } });
    assert.equal(listRes.status, 200);
    const { rows } = await listRes.json();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].punchType, 'lunch-out-time');
    assert.equal(rows[0].name, "'-Formula Name");

    const filteredListRes = await fetch(`${baseUrl}/api/admin/attendance?type=in-time`, {
      headers: { cookie }
    });
    assert.equal(filteredListRes.status, 200);
    const filteredList = await filteredListRes.json();
    assert.equal(filteredList.rows.length, 1);
    assert.equal(filteredList.rows[0].name, 'In User');

    const exportAll = await fetch(`${baseUrl}/api/admin/export`, { headers: { cookie } });
    assert.equal(exportAll.status, 200);
    const buf = Buffer.from(await exportAll.arrayBuffer());
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    assert.equal(wb.getWorksheet('Attendance').rowCount, 3);
    assert.equal(wb.getWorksheet('In Time').rowCount, 2);
    assert.equal(wb.getWorksheet('Lunch Out Time').rowCount, 2);
    assert.equal(wb.getWorksheet('Lunch In Time').rowCount, 1);
    assert.equal(wb.getWorksheet('Out Time').rowCount, 1);

    const exportFiltered = await fetch(`${baseUrl}/api/admin/export?type=lunch-out-time`, {
      headers: { cookie }
    });
    assert.equal(exportFiltered.status, 200);
    assert.equal(
      exportFiltered.headers.get('content-disposition'),
      'attachment; filename="attendance-all-lunch-out-time.xlsx"'
    );

    // Resetting employee link clears old passkey
    const resetRes = await fetch(
      `${baseUrl}/api/admin/employees/${emp1.employee.id}/reset-link`,
      { method: 'POST', headers: { cookie } }
    );
    assert.equal(resetRes.status, 200);
    const resetData = await resetRes.json();
    assert.equal(resetData.employee.registered, false);
    assert.equal(resetData.employee.hasPendingLink, true);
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
