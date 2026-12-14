'use strict';

const { userHandler } = require('./_shared/backend/http');
const { syncSheets } = require('./_shared/backend/services/sheets');

module.exports = userHandler('sheets-sync', syncSheets);
