'use strict';

const { loadConfig } = require('./src/config');
const { createDbPool, ensureSchema } = require('./src/db');
const { createSessionStore } = require('./src/sessions');
const { createAttendanceStore } = require('./src/attendance');
const { createHolidayStore } = require('./src/holidays');
const { createEmployeeStore } = require('./src/employees');
const { createSettingsStore } = require('./src/settings');
const { createAuditStore } = require('./src/audit');
const { createQueryStore } = require('./src/queries');
const { createApp } = require('./src/routes');

function buildApp() {
  const config = loadConfig();
  const db = createDbPool(config);
  const sessionStore = createSessionStore(db);
  const attendanceStore = createAttendanceStore(db, config.timezone);
  const holidayStore = createHolidayStore(db);
  const employeeStore = createEmployeeStore(db);
  const settingsStore = createSettingsStore(db, config);
  const auditStore = createAuditStore(db);
  const queryStore = createQueryStore(db);
  const app = createApp(config, {
    db,
    sessionStore,
    attendanceStore,
    holidayStore,
    employeeStore,
    settingsStore,
    auditStore,
    queryStore
  });
  return {
    app,
    config,
    db,
    sessionStore,
    attendanceStore,
    holidayStore,
    employeeStore,
    settingsStore,
    auditStore,
    queryStore
  };
}

async function startServer() {
  const {
    app,
    config,
    db,
    sessionStore,
    attendanceStore,
    holidayStore,
    employeeStore,
    settingsStore,
    auditStore,
    queryStore
  } = buildApp();

  const server = await new Promise((resolve, reject) => {
    const srv = app.listen(config.port, () => {
      console.log(`QR Attendance System listening on port ${config.port}`);
      resolve(srv);
    });
    srv.on('error', reject);
  });

  // Warm schema and default settings in background; /api routes also await ensureSchema(db)
  ensureSchema(db)
    .then(() =>
      Promise.all([
        sessionStore.init(),
        attendanceStore.init(),
        holidayStore.init(),
        employeeStore.init(),
        settingsStore.init(),
        auditStore.init(),
        queryStore.init()
      ])
    )
    .catch((err) => {
      console.error('Database schema initialization failed:', err.message);
    });

  return {
    app,
    server,
    config,
    db,
    sessionStore,
    attendanceStore,
    holidayStore,
    employeeStore,
    settingsStore,
    auditStore,
    queryStore
  };
}

if (require.main === module) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err.message);
    process.exit(1);
  });
}

module.exports = {
  buildApp,
  startServer
};
