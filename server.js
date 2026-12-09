'use strict';

const { loadConfig } = require('./src/config');
const { createSupabaseClient } = require('./src/supabase');
const { createSessionStore } = require('./src/sessions');
const { createAttendanceStore } = require('./src/attendance');
const { createApp } = require('./src/routes');

function buildApp() {
  const config = loadConfig();
  const supabase = createSupabaseClient(config);
  const sessionStore = createSessionStore(supabase);
  const attendanceStore = createAttendanceStore(supabase, config.timezone);
  const app = createApp(config, { sessionStore, attendanceStore });
  return { app, config, sessionStore, attendanceStore };
}

async function startServer() {
  const { app, config, sessionStore, attendanceStore } = buildApp();
  await Promise.all([sessionStore.init(), attendanceStore.init()]);

  const server = app.listen(config.port, () => {
    console.log(`QR Attendance System listening on port ${config.port}`);
  });

  return { app, server, config, sessionStore, attendanceStore };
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
