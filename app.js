'use strict';

const app = require('./server');

if (require.main === module && typeof app.startServer === 'function') {
  app.startServer().catch((err) => {
    console.error('Failed to start server:', err.message);
    process.exit(1);
  });
}

module.exports = app;
