'use strict';

const express = require('express');
const { startServer } = require('./server');

// cPanel Phusion Passenger loads app.js via require(), where require.main !== module,
// so startServer() must be invoked unconditionally for Passenger to capture .listen().
startServer().catch((err) => {
  console.error('Failed to start QR Attendance server:', err);
  const rawPort = process.env.PORT ? String(process.env.PORT).trim() : '';
  const port = /^\d+$/.test(rawPort) ? Number(rawPort) : rawPort || 3000;
  const fallback = express();
  fallback.use((_req, res) => {
    res.status(500).json({ error: err.message });
  });
  fallback.listen(port);
});
