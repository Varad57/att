'use strict';

const ExcelJS = require('exceljs');

const SHEET_NAME = 'Attendance';
const MONTHLY_SUMMARY_SHEET = 'Monthly Summary';
const HOLIDAYS_SHEET = 'Holidays';

const TYPE_SHEETS = [
  { type: 'in-time', name: 'In Time' },
  { type: 'lunch-out-time', name: 'Lunch Out Time' },
  { type: 'lunch-in-time', name: 'Lunch In Time' },
  { type: 'out-time', name: 'Out Time' }
];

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

const SUMMARY_COLUMNS = [
  { header: 'Employee Name', key: 'employeeName', width: 26 },
  { header: 'Month', key: 'month', width: 12 },
  { header: 'Total Days in Month', key: 'daysInMonth', width: 20 },
  { header: 'Holidays', key: 'holidaysCount', width: 12 },
  { header: 'Allocated Working Days', key: 'allocatedWorkingDays', width: 24 },
  { header: 'Total Working Days', key: 'totalWorkingDays', width: 20 },
  { header: 'Leave', key: 'leaveDays', width: 12 }
];

const HOLIDAY_COLUMNS = [
  { header: 'Date', key: 'date', width: 14 },
  { header: 'Holiday / Reason', key: 'label', width: 28 }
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

function normalizeEmployeeKey(name) {
  return String(name ?? '')
    .replace(/^'/, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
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

function configureWorksheet(sheet, columns, lastColumnLetter) {
  sheet.columns = columns.map((col) => ({
    header: col.header,
    key: col.key,
    width: col.width
  }));

  const headerRow = sheet.getRow(1);
  headerRow.font = { bold: true };
  headerRow.commit();

  sheet.views = [{ state: 'frozen', ySplit: 1 }];
  sheet.autoFilter = `A1:${lastColumnLetter}1`;
}

function addAttendanceWorksheet(workbook, sheetName, rows) {
  const sheet = workbook.addWorksheet(sheetName);
  configureWorksheet(sheet, COLUMNS, 'J');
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
  return sheet;
}

/**
 * Compute per-employee monthly working days, allocated working days, and leave count.
 */
function computeMonthlySummary({ monthStr, daysInMonth, rows, holidays }) {
  const holidayDates = new Set((holidays || []).map((h) => h.date));
  const holidaysCount = holidayDates.size;
  const allocatedWorkingDays = Math.max(0, daysInMonth - holidaysCount);

  const byEmployee = new Map();
  for (const row of rows || []) {
    const key = normalizeEmployeeKey(row.name);
    if (!key) continue;
    let entry = byEmployee.get(key);
    if (!entry) {
      entry = {
        employeeName: sanitizeForExcel(String(row.name).replace(/^'/, '').trim()),
        dates: new Set()
      };
      byEmployee.set(key, entry);
    }
    if (row.date) {
      entry.dates.add(row.date);
    }
  }

  const summary = Array.from(byEmployee.values())
    .sort((a, b) => a.employeeName.localeCompare(b.employeeName, undefined, { sensitivity: 'base' }))
    .map((entry) => {
      const totalWorkingDays = entry.dates.size;
      const leaveDays = Math.max(0, allocatedWorkingDays - totalWorkingDays);
      return {
        employeeName: entry.employeeName,
        month: monthStr,
        daysInMonth,
        holidaysCount,
        allocatedWorkingDays,
        totalWorkingDays,
        leaveDays
      };
    });

  return {
    month: monthStr,
    daysInMonth,
    holidaysCount,
    allocatedWorkingDays,
    employees: summary
  };
}

function buildWorkbookFromRows(rows, options = {}) {
  const workbook = new ExcelJS.Workbook();
  addAttendanceWorksheet(workbook, SHEET_NAME, rows);

  if (!options.punchType) {
    for (const def of TYPE_SHEETS) {
      const subset = rows.filter((r) => r.punchType === def.type);
      addAttendanceWorksheet(workbook, def.name, subset);
    }
  }

  return workbook;
}

function buildMonthlyWorkbook({ monthStr, daysInMonth, rows, holidays, punchType }) {
  const workbook = new ExcelJS.Workbook();
  const report = computeMonthlySummary({ monthStr, daysInMonth, rows, holidays });

  const summarySheet = workbook.addWorksheet(MONTHLY_SUMMARY_SHEET);
  configureWorksheet(summarySheet, SUMMARY_COLUMNS, 'G');
  for (const item of report.employees) {
    summarySheet.addRow(item);
  }

  const holidaysSheet = workbook.addWorksheet(HOLIDAYS_SHEET);
  configureWorksheet(holidaysSheet, HOLIDAY_COLUMNS, 'B');
  for (const holiday of holidays || []) {
    holidaysSheet.addRow({
      date: holiday.date,
      label: sanitizeForExcel(holiday.label)
    });
  }

  addAttendanceWorksheet(workbook, SHEET_NAME, rows);

  if (!punchType) {
    for (const def of TYPE_SHEETS) {
      const subset = rows.filter((r) => r.punchType === def.type);
      addAttendanceWorksheet(workbook, def.name, subset);
    }
  }

  return workbook;
}

async function exportRowsToBuffer(rows, options = {}) {
  const workbook = buildWorkbookFromRows(rows, options);
  const buf = await workbook.xlsx.writeBuffer();
  return Buffer.from(buf);
}

async function exportMonthlyWorkbookToBuffer(params) {
  const workbook = buildMonthlyWorkbook(params);
  const buf = await workbook.xlsx.writeBuffer();
  return Buffer.from(buf);
}

module.exports = {
  SHEET_NAME,
  MONTHLY_SUMMARY_SHEET,
  HOLIDAYS_SHEET,
  TYPE_SHEETS,
  COLUMNS,
  SUMMARY_COLUMNS,
  HOLIDAY_COLUMNS,
  sanitizeForExcel,
  formatInTimezone,
  getTodayDateString,
  computeMonthlySummary,
  buildWorkbookFromRows,
  buildMonthlyWorkbook,
  exportRowsToBuffer,
  exportMonthlyWorkbookToBuffer
};
