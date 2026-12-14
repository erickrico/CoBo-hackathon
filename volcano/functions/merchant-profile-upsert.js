'use strict';

// Authenticated RPC function (visibility: authenticated). Contract: contracts/cobo-api.md
const { userHandler } = require('./_shared/backend/http');
const { getDeps } = require('./_shared/backend/deps');
const { upsertProfile } = require('./_shared/backend/services/merchant');

exports.handler = userHandler('merchant-profile-upsert', upsertProfile, { getDeps });
