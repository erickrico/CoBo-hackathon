'use strict';

// Authenticated RPC function (visibility: authenticated). Contract: docs/contracts/pending-payments.md §3
const { userHandler } = require('./_shared/backend/http');
const { getDeps } = require('./_shared/backend/deps');
const { pendingSales } = require('./_shared/backend/services/sales');

exports.handler = userHandler('sales-pending', pendingSales, { getDeps });
