'use strict';
const cutover = require('./_shared/backend/cutover');
const { getDeps } = require('./_shared/backend/deps');
const { callback } = require('./_shared/backend/services/woocommerce');
const { AppError } = require('./_shared/backend/errors');
const { respond, errorResponse } = require('./_shared/backend/http');
const { extractHttpRequest } = require('./pey-webhook')._test;
async function handle(event,deps) {
  const req=extractHttpRequest(event);
  if(!req || req.method!=='POST') return respond(400,{error:'http_post_required'});
  try {return respond(200,await callback(deps,typeof req.rawBody==='string'?req.rawBody:Buffer.from(req.rawBody).toString('utf8'),req.headers));}
  catch(e) {return e instanceof AppError?errorResponse(e):respond(500,{error:'internal'});}
}
exports.handler = event => cutover.ingress('woocommerce-bridge', event, () => handle(event,getDeps()));
exports._test={handle};
