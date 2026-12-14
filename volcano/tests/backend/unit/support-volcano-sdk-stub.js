'use strict';

// Minimal offline stand-in for @volcano.dev/sdk used by provider-environment.test.js.
class VolcanoAuth {
  constructor(opts) { this.opts = opts; }
  database(name) { this.db = name; return this; }
  from() { throw new Error('stub: no database access in unit tests'); }
}
module.exports = { VolcanoAuth };
