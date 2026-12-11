'use strict';

const ExcelJS = require('exceljs');

const SHEET_NAME = 'Attendance';

const COLUMNS = [
  { header: 'Date', key: 'date', width: 14 },
  { header: 'Time', key: 'time', width: 12 },
  { header: 'Type', key: 'punchType', width: 18 },
  { header: 'Name', key: 'name', width: 26 },
  { header: 'Latitude', key: 'latitude', width: 14 },
  { header: 'Longitude', key: 'longitude', width: 14 },
  { header: 'Distance from office (m)', key: 'distance', width: 24 },
  { header: 'Accuracy (m)', key: 'accuracy', width: 15 },
  { header: 'Device ID', key: 'deviceId', width: 38 },
  { header: 'Session ID', key: 'sessionId', width: 28 }
];

/**
 * Prefix strings starting with =, +, -, or @ with a single quote to prevent Excel formula injection.
 */
function sanitizeForExcel(value) {
  const str = String(value ?? '');
  if (/^[=+\-@]/.test(str)) {
    return `'${str}`;
  }
  return str;
}

/**
 * Format a Date into { date: 'YYYY-MM-DD', time: 'HH:MM:SS' } in the configured IANA timezone.
 */
function formatInTimezone(dateObj, timezone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(dateObj);

  const map = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = part.value;
    }
  }

  return {
    date: `${map.year}-${map.month}-${map.day}`,
    time: `${map.hour}:${map.minute}:${map.second}`
  };
}

function getTodayDateString(timezone, now = new Date()) {
  return formatInTimezone(now, timezone).date;
}

function configureWorksheet(sheet) {
  sheet.columns = COLUMNS.map((col) => ({
    header: col.header,
    key: col.key,
    width: col.width
  }));

  const headerRow = sheet.getRow(1);
  headerRow.font = { bold: true };
  headerRow.commit();

  sheet.views = [{ state: 'frozen', ySplit: 1 }];
  sheet.autoFilter = 'A1:J1';
}

function buildWorkbookFromRows(rows) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(SHEET_NAME);
  configureWorksheet(sheet);
  for (const row of rows) {
    sheet.addRow({
      date: row.date,
      time: row.time,
      punchType: row.punchType,
      name: row.name,
      latitude: row.latitude,
      longitude: row.longitude,
      distance: row.distance,
      accuracy: row.accuracy,
      deviceId: row.deviceId,
      sessionId: row.sessionId
    });
  }
  return workbook;
}

async function exportRowsToBuffer(rows) {
  const workbook = buildWorkbookFromRows(rows);
  const buf = await workbook.xlsx.writeBuffer();
  return Buffer.from(buf);
}

module.exports = {
  SHEET_NAME,
  COLUMNS,
  sanitizeForExcel,
  formatInTimezone,
  getTodayDateString,
  buildWorkbookFromRows,
  exportRowsToBuffer
};
