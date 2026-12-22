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
const { getSlot, generateQrToken, verifyQrToken } = require('../src/token');
const { sanitizeForExcel, exportRowsToBuffer } = require('../src/excel');
const { normalizeName } = require('../src/attendance');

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
    assert.equal(normalizeName("'-Test  User"), '-test user');
  });
});
