'use strict';
const { userHandler } = require('./_shared/backend/http');
const { getDeps } = require('./_shared/backend/deps');
const { connect } = require('./_shared/backend/services/shopify');
exports.handler = userHandler('shopify-connect', connect, { getDeps });
