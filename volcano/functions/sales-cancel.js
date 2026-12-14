'use strict';

// Authenticated RPC function (visibility: authenticated). Contract: docs/contracts/pending-payments.md §3a
const { userHandler } = require('./_shared/backend/http');
const { getDeps } = require('./_shared/backend/deps');
const { cancelSale } = require('./_shared/backend/services/sales');

exports.handler = userHandler('sales-cancel', cancelSale, { getDeps });
