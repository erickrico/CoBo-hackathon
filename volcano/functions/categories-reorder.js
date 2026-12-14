'use strict';
const { userHandler } = require('./_shared/backend/http');
const { getDeps } = require('./_shared/backend/deps');
const { reorderCategories } = require('./_shared/backend/services/categories');
exports.handler = userHandler('categories-reorder', reorderCategories, { getDeps });
