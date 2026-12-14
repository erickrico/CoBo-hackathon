'use strict';

// Authenticated RPC function (visibility: authenticated). Contract: contracts/cobo-api.md
const { userHandler } = require('./_shared/backend/http');
const { getDeps } = require('./_shared/backend/deps');
const { archiveProduct } = require('./_shared/backend/services/catalog');

exports.handler = userHandler('products-archive', archiveProduct, { getDeps });
