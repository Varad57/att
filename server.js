
'use strict';
require('dotenv').config();


const express = require('express');
const { loadConfig } = require('./src/config');
const { createDbPool, ensureSchema } = require('./src/db');
const { createSessionStore } = require('./src/sessions');
const { createAttendanceStore } = require('./src/attendance');
const { createHolidayStore } = require('./src/holidays');
const { createEmployeeStore } = require('./src/employees');
const { createApp } = require('./src/routes');

function buildApp() {
  const config = loadConfig();
  const db = createDbPool(config);
  const sessionStore = createSessionStore(db);
  const attendanceStore = createAttendanceStore(db, config.timezone);
  const holidayStore = createHolidayStore(db);
  const employeeStore = createEmployeeStore(db);
  const app = createApp(config, {
    db,
    sessionStore,
    attendanceStore,
    holidayStore,
    employeeStore
  });
  return { app, config, db, sessionStore, attendanceStore, holidayStore, employeeStore };
}

async function startServer() {
  const { app, config, db, sessionStore, attendanceStore, holidayStore, employeeStore } =
    buildApp();
  await ensureSchema(db);
  await Promise.all([
    sessionStore.init(),
    attendanceStore.init(),
    holidayStore.init(),
    employeeStore.init()
  ]);

  const server = app.listen(config.port, () => {
    console.log(`QR Attendance System listening on port ${config.port}`);
  });

  return { app, server, config, db, sessionStore, attendanceStore, holidayStore, employeeStore };
}

let exportedApp = null;

if (require.main === module) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err.message);
    process.exit(1);
  });
} else {
  // Export Express app for Passenger / cPanel Node.js hosts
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
