'use strict';

const { describe, it } = require('node:test');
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

describe('attendance concurrency', () => {
  it('handles 50 parallel Passkey-verified submissions and exports all 50 rows to Excel', async () => {
    const config = parseConfig({
      ADMIN_PASSWORD: 'admin-test-password',
      APP_SECRET: 'super-secret-signing-key-for-tests',
      SUPABASE_URL: 'https://test-project.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
      COMPANY_LAT: '28.6139',
      COMPANY_LNG: '77.2090',
      RADIUS_METERS: '100'
    });

    const { supabase } = createMockSupabase(config);
    const sessionStore = createSessionStore(supabase);
    const employeeStore = createEmployeeStore(supabase);
    const attendanceStore = createAttendanceStore(supabase, config.timezone);
    await Promise.all([sessionStore.init(), employeeStore.init(), attendanceStore.init()]);

    const app = createApp(
      config,
      { sessionStore, employeeStore, attendanceStore },
      { disableRateLimit: true }
    );
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const parsedBase = new URL(baseUrl);

    try {
      const session = await sessionStore.startSession({
        minutes: 20,
        lat: 28.6139,
        lng: 77.209,
        radius: 100
      });
      const token = generateQrToken(
        session.secret,
        session.id,
        getSlot(Math.floor(Date.now() / 1000), config.qrRotateSeconds)
      );

      // Register 50 employees with virtual passkeys
      const enrolled = [];
      for (let i = 0; i < 50; i++) {
        const name = `Employee ${String.fromCharCode(65 + (i % 26))} ${String.fromCharCode(65 + Math.floor(i / 26))}`;
        const { employee, regToken } = await employeeStore.createEmployeeWithRegToken(name);
        const optRes = await fetch(`${baseUrl}/api/webauthn/register/options`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: regToken })
        });
        const regOpts = await optRes.json();
        const regCookie = (optRes.headers.get('set-cookie') || '').split(';')[0];
        const passkey = createVirtualPasskey();
        const cred = passkey.createRegistrationResponse({
          challenge: regOpts.challenge,
          rpId: parsedBase.hostname,
          origin: parsedBase.origin
        });
        const verifyRes = await fetch(`${baseUrl}/api/webauthn/register/verify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: regCookie },
          body: JSON.stringify({ token: regToken, credential: cred })
        });
        assert.equal(verifyRes.status, 200);

        const authOptRes = await fetch(`${baseUrl}/api/webauthn/auth/options`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: session.id, token })
        });
        const authOpts = await authOptRes.json();
        const authCookie = (authOptRes.headers.get('set-cookie') || '').split(';')[0];
        const assertion = passkey.createAuthenticationResponse({
          challenge: authOpts.challenge,
          rpId: parsedBase.hostname,
          origin: parsedBase.origin,
          userId: employee.id
        });
        enrolled.push({ assertion, authCookie });
      }

      const requests = enrolled.map(({ assertion, authCookie }) =>
        fetch(`${baseUrl}/api/attendance`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: authCookie },
          body: JSON.stringify({
            sessionId: session.id,
            token,
            punchType: 'in-time',
            assertion,
            lat: 28.6139,
            lng: 77.209,
            accuracy: 10
          })
        })
      );

      const responses = await Promise.all(requests);
      for (const res of responses) {
        assert.equal(res.status, 201);
      }

      const buf = await attendanceStore.exportBuffer();
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(buf);
      const ws = wb.getWorksheet('Attendance');
      assert.ok(ws);
      assert.equal(ws.rowCount, 51); // 1 header + 50 rows
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
