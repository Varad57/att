'use strict';

const express = require('express');
const { loadConfig } = require('./src/config');
const { createSupabaseClient } = require('./src/supabase');
const { createSessionStore } = require('./src/sessions');
const { createAttendanceStore } = require('./src/attendance');
const { createHolidayStore } = require('./src/holidays');
const { createEmployeeStore } = require('./src/employees');
const { createApp } = require('./src/routes');

function buildApp() {
  const config = loadConfig();
  const supabase = createSupabaseClient(config);
  const sessionStore = createSessionStore(supabase);
  const attendanceStore = createAttendanceStore(supabase, config.timezone);
  const holidayStore = createHolidayStore(supabase);
  const employeeStore = createEmployeeStore(supabase);
  const app = createApp(config, { sessionStore, attendanceStore, holidayStore, employeeStore });
  return { app, config, sessionStore, attendanceStore, holidayStore, employeeStore };
}

async function startServer() {
  const { app, config, sessionStore, attendanceStore, holidayStore, employeeStore } = buildApp();
  await Promise.all([
    sessionStore.init(),
    attendanceStore.init(),
    holidayStore.init(),
    employeeStore.init()
  ]);

  const server = app.listen(config.port, () => {
    console.log(`QR Attendance System listening on port ${config.port}`);
  });

  return { app, server, config, sessionStore, attendanceStore, holidayStore, employeeStore };
}

let exportedApp = null;

if (require.main === module) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err.message);
    process.exit(1);
  });
} else {
  // Export the Express app instance for Vercel's Express runtime
  try {
    exportedApp = buildApp().app;
  } catch (err) {
    console.error('Server initialization failed:', err.message);
    exportedApp = express();
    exportedApp.use((_req, res) => {
      res.status(500).json({ error: err.message });
    });
  }
  exportedApp.buildApp = buildApp;
  exportedApp.startServer = startServer;
}

module.exports = exportedApp || { buildApp, startServer };
