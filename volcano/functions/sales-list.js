'use strict';

// Authenticated RPC function (visibility: authenticated). Contract: contracts/cobo-api.md
const { userHandler } = require('./_shared/backend/http');
const { getDeps } = require('./_shared/backend/deps');
const { listSales } = require('./_shared/backend/services/sales');

exports.handler = userHandler('sales-list', listSales, { getDeps });
