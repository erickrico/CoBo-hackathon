'use strict';
const { userHandler } = require('./_shared/backend/http');
const { getDeps } = require('./_shared/backend/deps');
const { refresh } = require('./_shared/backend/services/woocommerce');
exports.handler = userHandler('woocommerce-refresh', refresh, { getDeps });
