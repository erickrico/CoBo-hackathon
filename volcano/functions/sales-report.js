'use strict';

// Authenticated RPC function (visibility: authenticated). Contract: contracts/cobo-api.md §5.2
const { userHandler } = require('./_shared/backend/http');
const { getDeps } = require('./_shared/backend/deps');
const { reportSales } = require('./_shared/backend/services/sales');

exports.handler = userHandler('sales-report', reportSales, { getDeps });
