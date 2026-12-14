'use strict';
const { userHandler } = require('./_shared/backend/http');
const { getDeps } = require('./_shared/backend/deps');
const { upsertCategory } = require('./_shared/backend/services/categories');
exports.handler = userHandler('categories-upsert', upsertCategory, { getDeps });
