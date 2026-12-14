'use strict';

// Authenticated RPC function (visibility: authenticated). Contract: contracts/cobo-api.md
const { userHandler } = require('./_shared/backend/http');
const { getDeps } = require('./_shared/backend/deps');
const { submitBankAccount } = require('./_shared/backend/services/merchant');

exports.handler = userHandler('bank-account-submit', submitBankAccount, { getDeps });
