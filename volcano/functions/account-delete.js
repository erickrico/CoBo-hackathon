'use strict';

const { userHandler } = require('./_shared/backend/http');
const { deleteAccount } = require('./_shared/backend/services/merchant');

module.exports = userHandler('account-delete', deleteAccount);
