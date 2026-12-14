'use strict';

// Authenticated RPC function (visibility: authenticated). Contract: contracts/cobo-api.md §3.2
const { userHandler } = require('./_shared/backend/http');
const { getDeps } = require('./_shared/backend/deps');
const { updateSettings } = require('./_shared/backend/services/merchant');

exports.handler = userHandler('merchant-settings-update', updateSettings, { getDeps });
