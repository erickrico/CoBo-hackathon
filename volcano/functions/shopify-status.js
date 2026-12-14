'use strict';
const { userHandler } = require('./_shared/backend/http');
const { getDeps } = require('./_shared/backend/deps');
const { status } = require('./_shared/backend/services/shopify');
exports.handler = userHandler('shopify-status', status, { getDeps });
