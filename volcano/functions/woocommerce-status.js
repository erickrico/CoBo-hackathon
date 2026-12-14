'use strict';
const { userHandler } = require('./_shared/backend/http');
const { getDeps } = require('./_shared/backend/deps');
const { status } = require('./_shared/backend/services/woocommerce');
exports.handler = userHandler('woocommerce-status', status, { getDeps });
