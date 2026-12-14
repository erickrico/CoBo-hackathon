'use strict';

// Authenticated RPC function (visibility: authenticated). Contract: contracts/cobo-api.md
const { userHandler } = require('./_shared/backend/http');
const { getDeps } = require('./_shared/backend/deps');
const { registerDevice } = require('./_shared/backend/services/devices');

exports.handler = userHandler('devices-register', registerDevice, { getDeps });
