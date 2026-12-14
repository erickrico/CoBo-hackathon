'use strict';

const { userHandler } = require('./_shared/backend/http');
const { disconnectSheets } = require('./_shared/backend/services/sheets');

module.exports = userHandler('sheets-disconnect', disconnectSheets);
