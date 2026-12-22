'use strict';

const express = require('express');
const { loadConfig } = require('./src/config');
const { createSupabaseClient } = require('./src/supabase');
const { createSessionStore } = require('./src/sessions');
const { createEmployeeStore } = require('./src/employees');
const { createAttendanceStore } = require('./src/attendance');
const { createApp } = require('./src/routes');

function buildApp() {
  const config = loadConfig();
  const supabase = createSupabaseClient(config);
  const sessionStore = createSessionStore(supabase);
  const employeeStore = createEmployeeStore(supabase);
  const attendanceStore = createAttendanceStore(supabase, config.timezone);
  const app = createApp(config, { sessionStore, employeeStore, attendanceStore });
  return { app, config, sessionStore, employeeStore, attendanceStore };
}

async function startServer() {
  const { app, config, sessionStore, employeeStore, attendanceStore } = buildApp();
  await Promise.all([sessionStore.init(), employeeStore.init(), attendanceStore.init()]);

  const server = app.listen(config.port, () => {
    console.log(`QR Attendance System listening on port ${config.port}`);
  });

  return { app, server, config, sessionStore, employeeStore, attendanceStore };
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
