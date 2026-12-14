'use strict';

// Authenticated RPC function (visibility: authenticated). Contract: contracts/cobo-api.md
const { userHandler } = require('./_shared/backend/http');
const { getDeps } = require('./_shared/backend/deps');
const { getSale } = require('./_shared/backend/services/sales');

exports.handler = userHandler('sales-get', getSale, { getDeps });
