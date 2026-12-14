'use strict';

// DEMO ONLY. Authenticated, merchant-scoped simulation controls; returns 501
// unless the backend runs PEY_MODE=demo. Never moves money. Contract §9.
const { userHandler } = require('./_shared/backend/http');
const { getDeps } = require('./_shared/backend/deps');
const { demoControl } = require('./_shared/backend/services/demo');

exports.handler = userHandler('demo-controls', demoControl, { getDeps });
