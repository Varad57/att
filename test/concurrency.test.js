'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const ExcelJS = require('exceljs');

const { parseConfig } = require('../src/config');
const { createSessionStore } = require('../src/sessions');
const { createAttendanceStore } = require('../src/attendance');
const { createHolidayStore } = require('../src/holidays');
const { createApp } = require('../src/routes');
const { generateStaticQrToken } = require('../src/token');
const { createMockSupabase } = require('./helpers/mockSupabase');

describe('attendance concurrency', () => {
  it('handles 50 parallel valid submissions and exports all 50 rows to Excel', async () => {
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
    const attendanceStore = createAttendanceStore(supabase, config.timezone);
    const holidayStore = createHolidayStore(supabase);
    await Promise.all([sessionStore.init(), attendanceStore.init(), holidayStore.init()]);

    const app = createApp(
      config,
      { sessionStore, attendanceStore, holidayStore },
      { disableRateLimit: true }
    );
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      const session = await sessionStore.startSession({
        minutes: 20,
        lat: 28.6139,
        lng: 77.209,
        radius: 100
      });
      const token = generateStaticQrToken(session.secret, session.id);

      const requests = Array.from({ length: 50 }, (_, i) =>
        fetch(`${baseUrl}/api/attendance`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: session.id,
            token,
            name: `Employee ${String.fromCharCode(65 + (i % 26))} ${String.fromCharCode(65 + Math.floor(i / 26))}`,
            punchType: 'in-time',
            deviceId: `device-${i}`,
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
