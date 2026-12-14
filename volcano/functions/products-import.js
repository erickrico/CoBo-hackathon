'use strict';

// Authenticated RPC function (visibility: authenticated). Contract: contracts/cobo-api.md §4
const { userHandler } = require('./_shared/backend/http');
const { getDeps } = require('./_shared/backend/deps');
const { importProducts } = require('./_shared/backend/services/catalog');

exports.handler = userHandler('products-import', importProducts, { getDeps });
