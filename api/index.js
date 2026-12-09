'use strict';

const { buildApp } = require('../server');

let cachedApp = null;

module.exports = (req, res) => {
  if (!cachedApp) {
    cachedApp = buildApp().app;
  }
  return cachedApp(req, res);
};
