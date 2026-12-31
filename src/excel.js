'use strict';

const ExcelJS = require('exceljs');

const SHEET_NAME = 'Attendance';
const MONTHLY_SUMMARY_SHEET = 'Monthly Summary';
const SALARY_SHEET = 'Salary Sheet';
const DAILY_LOG_SHEET = 'Daily Log';
const HOLIDAYS_SHEET = 'Holidays';

const EXPECTED_IN_MINUTES = 10 * 60; // 10:00 AM constant
const LATE_CUTOFF_MINUTES = 14 * 60; // Only calculate late minutes if In Time is before 2:00 PM
const LUNCH_MIN_WINDOW_MINUTES = 60; // Allotted lunch window from Lunch Out; late return adds Lunch Late min
const FULL_DAY_MINUTES = 8 * 60; // Standard 8-hour shift for extra/less calculation
const FULL_DAY_MIN_MINUTES = 7 * 60 + 30; // >= 7 hrs 30 min (7.5 hrs) -> 1 full day
const HALF_DAY_MIN_MINUTES = 4 * 60; // 4 to 5 hours -> 0.5 half day (240 min benchmark)
const HALF_DAY_MAX_MINUTES = 5 * 60;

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

const DAILY_LOG_COLUMNS = [
  { header: 'Date', key: 'date', width: 14 },
  { header: 'Employee Name', key: 'employeeName', width: 26 },
  { header: 'In Time', key: 'inTime', width: 12 },
  { header: 'Lunch Out Time', key: 'lunchOutTime', width: 15 },
  { header: 'Lunch In Time', key: 'lunchInTime', width: 15 },
  { header: 'Out Time', key: 'outTime', width: 12 },
  { header: 'Late (min)', key: 'lateMinutes', width: 12 },
  { header: 'Worked Time', key: 'workedFormatted', width: 14 },
  { header: 'Extra / Less', key: 'extraLessFormatted', width: 18 },
  { header: 'Day Status', key: 'dayStatus', width: 14 },
  { header: 'Day Credit', key: 'dayCredit', width: 12 }
];

const SUMMARY_COLUMNS = [
  { header: 'Employee Name', key: 'employeeName', width: 26 },
  { header: 'Month', key: 'month', width: 12 },
  { header: 'Total Days in Month', key: 'daysInMonth', width: 20 },
  { header: 'Holidays', key: 'holidaysCount', width: 12 },
  { header: 'Allocated Working Days', key: 'allocatedWorkingDays', width: 24 },
  { header: 'Full Days', key: 'fullDays', width: 12 },
  { header: 'Half Days', key: 'halfDays', width: 12 },
  { header: 'Total Working Days', key: 'totalWorkingDays', width: 20 },
  { header: 'Incomplete Days', key: 'incompleteDays', width: 18 },
  { header: 'Leave', key: 'leaveDays', width: 12 },
  { header: 'Late Count', key: 'lateCount', width: 13 },
  { header: 'Total Late (min)', key: 'totalLateMinutes', width: 16 },
  { header: 'Extra / Less', key: 'totalExtraLessFormatted', width: 20 }
];

const HOLIDAY_COLUMNS = [
  { header: 'Date', key: 'date', width: 14 },
  { header: 'Holiday / Reason', key: 'label', width: 28 }
];

const SALARY_COLUMNS = [
  { header: 'Employee Name', key: 'employeeName', width: 26 },
  { header: 'Monthly Salary', key: 'monthlySalary', width: 16 },
  { header: 'Allocated Days', key: 'allocatedWorkingDays', width: 16 },
  { header: 'Total Working Days', key: 'totalWorkingDays', width: 18 },
  { header: 'Total Working Hours', key: 'totalWorkingHoursFormatted', width: 20 },
  { header: '1 Hr Rate', key: 'hourlyRate', width: 13 },
  { header: 'Prev Carry', key: 'prevCarryFormatted', width: 18 },
  { header: 'Current Extra / Less', key: 'totalExtraLessFormatted', width: 20 },
  { header: 'Net Extra / Less', key: 'netExtraLessFormatted', width: 20 },
  { header: 'Extra / Less Amount', key: 'extraLessAmount', width: 20 },
  { header: 'Carry to Next Month', key: 'carryNextFormatted', width: 20 },
  { header: 'Salary Deduction', key: 'salaryDeduction', width: 18 },
  { header: 'Net Payable Salary', key: 'netPayableSalary', width: 20 }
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
    .replace(/\s+/g, '')
    .toLowerCase();
}

/**
 * Parse HH:MM or HH:MM:SS into integer minutes since midnight. Returns null if invalid.
 */
function parseTimeToMinutes(timeStr) {
  if (typeof timeStr !== 'string') return null;
  const match = timeStr.trim().match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    return null;
  }
  return hours * 60 + minutes;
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

function formatDurationHm(totalMinutes) {
  const safe = Math.max(0, Math.round(Number(totalMinutes) || 0));
  const hrs = Math.floor(safe / 60);
  const mins = safe % 60;
  return `${hrs}h ${String(mins).padStart(2, '0')}m`;
}

function formatSignedDurationHm(totalMinutes) {
  const val = Math.round(Number(totalMinutes) || 0);
  if (val === 0) {
    return '0h 00m (0m)';
  }
  const sign = val > 0 ? '+' : '-';
  const abs = Math.abs(val);
  const hrs = Math.floor(abs / 60);
  const mins = abs % 60;
  return `${sign}${hrs}h ${String(mins).padStart(2, '0')}m (${sign}${abs}m)`;
}

function resolveShiftRules(rules) {
  if (!rules || typeof rules !== 'object') {
    return {
      expectedInMinutes: EXPECTED_IN_MINUTES,
      lunchMinWindowMinutes: LUNCH_MIN_WINDOW_MINUTES,
      standardShiftMinutes: FULL_DAY_MINUTES,
      fullDayMinMinutes: FULL_DAY_MIN_MINUTES,
      halfDayMinMinutes: HALF_DAY_MIN_MINUTES,
      halfDayMaxMinutes: HALF_DAY_MAX_MINUTES
    };
  }
  const parsedExpectedIn =
    typeof rules.expectedInTime === 'string'
      ? parseTimeToMinutes(rules.expectedInTime)
      : null;
  const expectedInMinutes =
    parsedExpectedIn !== null
      ? parsedExpectedIn
      : Number.isFinite(rules.expectedInMinutes)
        ? rules.expectedInMinutes
        : EXPECTED_IN_MINUTES;
  return {
    expectedInMinutes,
    lunchMinWindowMinutes: Number.isFinite(rules.lunchMinWindowMinutes)
      ? rules.lunchMinWindowMinutes
      : LUNCH_MIN_WINDOW_MINUTES,
    standardShiftMinutes: Number.isFinite(rules.standardShiftMinutes)
      ? rules.standardShiftMinutes
      : FULL_DAY_MINUTES,
    fullDayMinMinutes: Number.isFinite(rules.fullDayMinMinutes)
      ? rules.fullDayMinMinutes
      : FULL_DAY_MIN_MINUTES,
    halfDayMinMinutes: Number.isFinite(rules.halfDayMinMinutes)
      ? rules.halfDayMinMinutes
      : HALF_DAY_MIN_MINUTES,
    halfDayMaxMinutes: Number.isFinite(rules.halfDayMaxMinutes)
      ? rules.halfDayMaxMinutes
      : HALF_DAY_MAX_MINUTES
  };
}

/**
 * Compute per-(date, employee) daily times, late minutes, worked minutes
 * with the minimum lunch window, extra/less minutes, and day credit.
 */
function buildDailyAttendanceRecords(rows, rules) {
  const shift = resolveShiftRules(rules);
  const grouped = new Map();

  for (const row of rows || []) {
    const key = normalizeEmployeeKey(row.name);
    if (!key || !row.date) continue;
    const mapKey = `${row.date}::${key}`;
    let record = grouped.get(mapKey);
    if (!record) {
      record = {
        date: row.date,
        employeeKey: key,
        employeeName: sanitizeForExcel(String(row.name).replace(/^'/, '').trim()),
        punches: {}
      };
      grouped.set(mapKey, record);
    }
    const punchType = String(row.punchType || 'in-time');
    if (!record.punches[punchType]) {
      record.punches[punchType] = row.time;
    }
  }

  const records = [];
  for (const rec of grouped.values()) {
    const inTime = rec.punches['in-time'] || '';
    const lunchOutTime = rec.punches['lunch-out-time'] || '';
    const lunchInTime = rec.punches['lunch-in-time'] || '';
    const outTime = rec.punches['out-time'] || '';

    const inMin = parseTimeToMinutes(inTime);
    const lunchOutMin = parseTimeToMinutes(lunchOutTime);
    const lunchInMin = parseTimeToMinutes(lunchInTime);
    const outMin = parseTimeToMinutes(outTime);

    // Morning late only counts if In Time is before 2:00 PM (so afternoon half-days aren't marked late);
    // Lunch late counts if Lunch In exceeds Lunch Out + allotted lunch window.
    const morningLate =
      inMin !== null && inMin < LATE_CUTOFF_MINUTES
        ? Math.max(0, inMin - shift.expectedInMinutes)
        : 0;
    const lunchLate =
      lunchOutMin !== null && lunchInMin !== null
        ? Math.max(0, lunchInMin - (lunchOutMin + shift.lunchMinWindowMinutes))
        : 0;
    const lateMinutes = morningLate + lunchLate;

    let workedMinutes = null;
    if (inMin !== null && lunchOutMin !== null && lunchInMin !== null && outMin !== null) {
      const morningMin = Math.max(0, lunchOutMin - inMin);
      const effectiveLunchInMin = Math.max(lunchInMin, lunchOutMin + shift.lunchMinWindowMinutes);
      const afternoonMin = Math.max(0, outMin - effectiveLunchInMin);
      workedMinutes = morningMin + afternoonMin;
    } else if (inMin !== null && outMin !== null) {
      workedMinutes = Math.max(0, outMin - inMin);
    } else if (inMin !== null && lunchOutMin !== null) {
      workedMinutes = Math.max(0, lunchOutMin - inMin);
    } else if (lunchInMin !== null && outMin !== null) {
      workedMinutes = Math.max(0, outMin - lunchInMin);
    }

    let dayCredit = 0;
    let dayStatus = 'Incomplete';
    let extraLessMinutes = 0;
    if (workedMinutes !== null) {
      if (workedMinutes >= shift.fullDayMinMinutes) {
        dayCredit = 1;
        dayStatus = 'Full Day';
        extraLessMinutes = workedMinutes - shift.standardShiftMinutes;
      } else if (
        workedMinutes >= shift.halfDayMinMinutes &&
        workedMinutes <= shift.halfDayMaxMinutes
      ) {
        dayCredit = 0.5;
        dayStatus = 'Half Day';
        extraLessMinutes = workedMinutes - shift.halfDayMinMinutes;
      }
    }

    const totalWorkedMinutes = workedMinutes !== null ? workedMinutes : 0;
    const workedHours = workedMinutes !== null ? Number((workedMinutes / 60).toFixed(2)) : 0;

    records.push({
      date: rec.date,
      employeeKey: rec.employeeKey,
      employeeName: rec.employeeName,
      inTime,
      lunchOutTime,
      lunchInTime,
      outTime,
      lateMinutes,
      workedMinutes: totalWorkedMinutes,
      workedHours,
      workedFormatted: formatDurationHm(totalWorkedMinutes),
      extraLessMinutes,
      extraLessFormatted: formatSignedDurationHm(extraLessMinutes),
      hasCompletedPair: workedMinutes !== null,
      dayStatus,
      dayCredit
    });
  }

  records.sort((a, b) => {
    if (a.date !== b.date) return a.date.localeCompare(b.date);
    return a.employeeName.localeCompare(b.employeeName, undefined, { sensitivity: 'base' });
  });

  return records;
}

/**
 * Compute per-employee monthly summary using daily worked hours, late counts, extra/less balance,
 * previous carry-forward, and monthly salary sheet amounts.
 */
function computeMonthlySummary({
  monthStr,
  daysInMonth,
  rows,
  holidays,
  rules,
  registeredEmployees,
  previousCarryMap
}) {
  const shift = resolveShiftRules(rules);
  const holidayDates = new Set((holidays || []).map((h) => h.date));
  const holidaysCount = holidayDates.size;
  const allocatedWorkingDays = Math.max(0, daysInMonth - holidaysCount);
  const allocatedWorkingHours = Number(
    ((allocatedWorkingDays * shift.standardShiftMinutes) / 60).toFixed(2)
  );

  const regByKey = new Map();
  for (const reg of registeredEmployees || []) {
    const rawName = typeof reg === 'string' ? reg : reg && (reg.displayName || reg.name);
    const displayName = sanitizeForExcel(String(rawName || '').replace(/^'/, '').trim());
    const key = (reg && reg.nameKey) || normalizeEmployeeKey(displayName);
    if (!key) continue;
    regByKey.set(key, {
      nameKey: key,
      displayName: displayName || key,
      monthlySalary: Number((reg && reg.monthlySalary) || 0)
    });
  }

  const dailyRecords = buildDailyAttendanceRecords(rows, rules);
  const byEmployee = new Map();

  for (const rec of dailyRecords) {
    let emp = byEmployee.get(rec.employeeKey);
    if (!emp) {
      const regInfo = regByKey.get(rec.employeeKey);
      emp = {
        nameKey: rec.employeeKey,
        employeeName: rec.employeeName,
        monthlySalary: regInfo ? regInfo.monthlySalary : 0,
        fullDays: 0,
        halfDays: 0,
        incompleteDays: 0,
        lateCount: 0,
        totalLateMinutes: 0,
        totalWorkedMinutes: 0,
        totalExtraLessMinutes: 0
      };
      byEmployee.set(rec.employeeKey, emp);
    }

    if (rec.dayCredit === 1) {
      emp.fullDays += 1;
    } else if (rec.dayCredit === 0.5) {
      emp.halfDays += 1;
    } else {
      emp.incompleteDays += 1;
    }

    if (rec.lateMinutes > 0) {
      emp.lateCount += 1;
      emp.totalLateMinutes += rec.lateMinutes;
    }

    emp.totalWorkedMinutes += rec.workedMinutes;

    if (rec.dayCredit === 1 || rec.dayCredit === 0.5) {
      emp.totalExtraLessMinutes += rec.extraLessMinutes;
    }
  }

  for (const [key, regInfo] of regByKey.entries()) {
    if (byEmployee.has(key)) continue;
    byEmployee.set(key, {
      nameKey: key,
      employeeName: regInfo.displayName,
      monthlySalary: regInfo.monthlySalary,
      fullDays: 0,
      halfDays: 0,
      incompleteDays: 0,
      lateCount: 0,
      totalLateMinutes: 0,
      totalWorkedMinutes: 0,
      totalExtraLessMinutes: 0
    });
  }

  const employees = Array.from(byEmployee.values())
    .sort((a, b) => a.employeeName.localeCompare(b.employeeName, undefined, { sensitivity: 'base' }))
    .map((emp) => {
      const totalWorkingDays = emp.fullDays + emp.halfDays * 0.5;
      const leaveDays = Math.max(0, allocatedWorkingDays - totalWorkingDays);
      const monthlySalary = Number((emp.monthlySalary || 0).toFixed(2));
      const rawHourlyRate =
        allocatedWorkingHours > 0 && monthlySalary > 0
          ? monthlySalary / allocatedWorkingHours
          : 0;
      const hourlyRate = Number(rawHourlyRate.toFixed(2));

      const prevCarryMinutes = Math.max(
        0,
        Math.round(Number((previousCarryMap && previousCarryMap[emp.nameKey]) || 0))
      );
      const netExtraLessMinutes = prevCarryMinutes + emp.totalExtraLessMinutes;
      const extraLessAmount = Number(((netExtraLessMinutes / 60) * rawHourlyRate).toFixed(2));

      const salaryDeduction =
        netExtraLessMinutes < 0
          ? Number(Math.abs((netExtraLessMinutes / 60) * rawHourlyRate).toFixed(2))
          : 0;
      const carryNextMinutes = netExtraLessMinutes > 0 ? netExtraLessMinutes : 0;

      const scheduledMinutes =
        emp.fullDays * shift.standardShiftMinutes + emp.halfDays * shift.halfDayMinMinutes;
      const basePay = Number(((scheduledMinutes / 60) * rawHourlyRate).toFixed(2));
      const netPayableSalary = Math.max(0, Number((basePay - salaryDeduction).toFixed(2)));

      return {
        nameKey: emp.nameKey,
        employeeName: emp.employeeName,
        month: monthStr,
        daysInMonth,
        holidaysCount,
        allocatedWorkingDays,
        allocatedWorkingHours,
        monthlySalary,
        hourlyRate,
        fullDays: emp.fullDays,
        halfDays: emp.halfDays,
        totalWorkingDays,
        totalWorkedMinutes: emp.totalWorkedMinutes,
        totalWorkingHours: Number((emp.totalWorkedMinutes / 60).toFixed(2)),
        totalWorkingHoursFormatted: formatDurationHm(emp.totalWorkedMinutes),
        incompleteDays: emp.incompleteDays,
        leaveDays,
        lateCount: emp.lateCount,
        totalLateMinutes: emp.totalLateMinutes,
        prevCarryMinutes,
        prevCarryFormatted: formatSignedDurationHm(prevCarryMinutes),
        totalExtraLessMinutes: emp.totalExtraLessMinutes,
        totalExtraLessFormatted: formatSignedDurationHm(emp.totalExtraLessMinutes),
        netExtraLessMinutes,
        netExtraLessFormatted: formatSignedDurationHm(netExtraLessMinutes),
        extraLessAmount,
        carryNextMinutes,
        carryNextFormatted: formatSignedDurationHm(carryNextMinutes),
        basePay,
        salaryDeduction,
        netPayableSalary
      };
    });

  return {
    month: monthStr,
    daysInMonth,
    holidaysCount,
    allocatedWorkingDays,
    allocatedWorkingHours,
    dailyRecords,
    employees
  };
}

function addDailyLogWorksheet(workbook, dailyRecords) {
  const sheet = workbook.addWorksheet(DAILY_LOG_SHEET);
  configureWorksheet(sheet, DAILY_LOG_COLUMNS, 'K');
  for (const rec of dailyRecords) {
    sheet.addRow({
      date: rec.date,
      employeeName: rec.employeeName,
      inTime: rec.inTime,
      lunchOutTime: rec.lunchOutTime,
      lunchInTime: rec.lunchInTime,
      outTime: rec.outTime,
      lateMinutes: rec.lateMinutes,
      workedHours: rec.workedFormatted,
      workedFormatted: rec.workedFormatted,
      extraLessMinutes: rec.extraLessFormatted,
      extraLessFormatted: rec.extraLessFormatted,
      dayStatus: rec.dayStatus,
      dayCredit: rec.dayCredit
    });
  }
  return sheet;
}

function applyWorkbookBranding(workbook, companyName) {
  const brand = typeof companyName === 'string' && companyName.trim() ? companyName.trim() : '';
  if (!brand) {
    return;
  }
  workbook.company = brand;
  workbook.title = `${brand} Attendance Report`;
  for (const sheet of workbook.worksheets) {
    sheet.headerFooter.oddHeader = `&C&B${brand.replace(/&/g, '')} - ${sheet.name}`;
  }
}

function buildWorkbookFromRows(rows, options = {}) {
  const workbook = new ExcelJS.Workbook();

  if (!options.punchType) {
    addDailyLogWorksheet(workbook, buildDailyAttendanceRecords(rows, options.rules));
    addAttendanceWorksheet(workbook, SHEET_NAME, rows);
    for (const def of TYPE_SHEETS) {
      const subset = rows.filter((r) => r.punchType === def.type);
      addAttendanceWorksheet(workbook, def.name, subset);
    }
  } else {
    addAttendanceWorksheet(workbook, SHEET_NAME, rows);
  }

  applyWorkbookBranding(workbook, options.companyName);
  return workbook;
}

function buildMonthlyWorkbook({
  monthStr,
  daysInMonth,
  rows,
  holidays,
  punchType,
  rules,
  companyName,
  registeredEmployees,
  previousCarryMap
}) {
  const workbook = new ExcelJS.Workbook();
  const report = computeMonthlySummary({
    monthStr,
    daysInMonth,
    rows,
    holidays,
    rules,
    registeredEmployees,
    previousCarryMap
  });

  const summarySheet = workbook.addWorksheet(MONTHLY_SUMMARY_SHEET);
  configureWorksheet(summarySheet, SUMMARY_COLUMNS, 'M');
  for (const item of report.employees) {
    summarySheet.addRow(item);
  }

  const salarySheet = workbook.addWorksheet(SALARY_SHEET);
  configureWorksheet(salarySheet, SALARY_COLUMNS, 'M');
  for (const item of report.employees) {
    salarySheet.addRow(item);
  }

  addDailyLogWorksheet(workbook, report.dailyRecords);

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

  applyWorkbookBranding(workbook, companyName);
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
  SALARY_SHEET,
  DAILY_LOG_SHEET,
  HOLIDAYS_SHEET,
  EXPECTED_IN_MINUTES,
  LUNCH_MIN_WINDOW_MINUTES,
  FULL_DAY_MINUTES,
  FULL_DAY_MIN_MINUTES,
  HALF_DAY_MIN_MINUTES,
  HALF_DAY_MAX_MINUTES,
  resolveShiftRules,
  TYPE_SHEETS,
  COLUMNS,
  DAILY_LOG_COLUMNS,
  SUMMARY_COLUMNS,
  SALARY_COLUMNS,
  HOLIDAY_COLUMNS,
  sanitizeForExcel,
  normalizeEmployeeKey,
  parseTimeToMinutes,
  formatDurationHm,
  formatSignedDurationHm,
  formatInTimezone,
  getTodayDateString,
  buildDailyAttendanceRecords,
  computeMonthlySummary,
  buildWorkbookFromRows,
  buildMonthlyWorkbook,
  exportRowsToBuffer,
  exportMonthlyWorkbookToBuffer
};
