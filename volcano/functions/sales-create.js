'use strict';

// Authenticated RPC function (visibility: authenticated). Contract: contracts/cobo-api.md
const { userHandler } = require('./_shared/backend/http');
const { getDeps } = require('./_shared/backend/deps');
const { createSale } = require('./_shared/backend/services/sales');

exports.handler = userHandler('sales-create', createSale, { getDeps });
