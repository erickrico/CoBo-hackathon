'use strict';
const { userHandler } = require('./_shared/backend/http');
const { getDeps } = require('./_shared/backend/deps');
const { listCategories } = require('./_shared/backend/services/categories');
exports.handler = userHandler('categories-list', listCategories, { getDeps });
