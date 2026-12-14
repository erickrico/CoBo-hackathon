'use strict';

// Authenticated RPC function (visibility: authenticated). Contract: contracts/cobo-api.md
const { userHandler } = require('./_shared/backend/http');
const { getDeps } = require('./_shared/backend/deps');
const { preparePhotoUpload } = require('./_shared/backend/services/photos');

exports.handler = userHandler('product-photo-prepare', preparePhotoUpload, { getDeps });
