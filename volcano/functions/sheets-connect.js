'use strict';

const { userHandler } = require('./_shared/backend/http');
const { connectSheets } = require('./_shared/backend/services/sheets');

module.exports = userHandler('sheets-connect', connectSheets);
