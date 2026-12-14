'use strict';

const crypto = require('crypto');
const { err } = require('./errors');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PHONE_RE = /^\+52[0-9]{10}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const ICON_RE = /^[a-z0-9_-]{1,40}$/;
const MAX_CENTS = 9999999;

/** Collects field errors and throws one VALIDATION_FAILED at the end. */
class Checker {
  constructor(input) {
    this.input = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    this.fields = {};
    this.out = {};
  }

  fail(field, reason) {
    if (!this.fields[field]) this.fields[field] = reason;
  }

  str(field, { min = 1, max, optional = false, trim = true } = {}) {
    let v = this.input[field];
    if (v == null || v === '') {
      if (optional) return (this.out[field] = null);
      this.fail(field, 'required');
      return null;
    }
    if (typeof v !== 'string') return this.fail(field, 'must be a string'), null;
    if (trim) v = v.trim().replace(/\s+/g, ' ');
    const len = [...v].length;
    if (len < min) return this.fail(field, `min ${min} characters`), null;
    if (max && len > max) return this.fail(field, `max ${max} characters`), null;
    return (this.out[field] = v);
  }

  match(field, re, reason, opts) {
    const v = this.str(field, opts);
    if (v != null && !re.test(v)) {
      this.fail(field, reason);
      return null;
    }
    return v;
  }

  int(field, { min, max, optional = false } = {}) {
    const v = this.input[field];
    if (v == null) {
      if (optional) return (this.out[field] = null);
      this.fail(field, 'required');
      return null;
    }
    if (!Number.isSafeInteger(v)) return this.fail(field, 'must be an integer'), null;
    if (min != null && v < min) return this.fail(field, `min ${min}`), null;
    if (max != null && v > max) return this.fail(field, `max ${max}`), null;
    return (this.out[field] = v);
  }

  bool(field, { optional = false, dflt = null } = {}) {
    const v = this.input[field];
    if (v == null) {
      if (optional) return (this.out[field] = dflt);
      this.fail(field, 'required');
      return null;
    }
    if (typeof v !== 'boolean') return this.fail(field, 'must be a boolean'), null;
    return (this.out[field] = v);
  }

  uuid(field, { optional = false } = {}) {
    const v = this.input[field];
    if (v == null) {
      if (optional) return (this.out[field] = null);
      this.fail(field, 'required');
      return null;
    }
    if (typeof v !== 'string' || !UUID_RE.test(v)) return this.fail(field, 'must be a UUID'), null;
    return (this.out[field] = v.toLowerCase());
  }

  oneOf(field, values, { optional = false } = {}) {
    const v = this.input[field];
    if (v == null) {
      if (optional) return (this.out[field] = null);
      this.fail(field, 'required');
      return null;
    }
    if (!values.includes(v)) return this.fail(field, `one of ${values.join(', ')}`), null;
    return (this.out[field] = v);
  }

  done() {
    if (Object.keys(this.fields).length > 0) throw err.validation(this.fields);
    return this.out;
  }
}

/** CLABE: 18 digits, control digit = (10 - (Σ (d_i * w_i mod 10) mod 10)) mod 10, weights 3,7,1. */
function isValidClabe(clabe) {
  if (typeof clabe !== 'string' || !/^[0-9]{18}$/.test(clabe)) return false;
  const w = [3, 7, 1];
  let sum = 0;
  for (let i = 0; i < 17; i += 1) sum += (Number(clabe[i]) * w[i % 3]) % 10;
  return (10 - (sum % 10)) % 10 === Number(clabe[17]);
}

function maskClabe(clabe) {
  if (typeof clabe !== 'string' || clabe.length < 4) return null;
  return `•••• •••• •••• ${clabe.slice(-4)}`;
}

/** Stable hash of a request body for idempotency conflict detection. */
function requestHash(value) {
  const stable = (v) => {
    if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
    if (v && typeof v === 'object') {
      return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
    }
    return JSON.stringify(v === undefined ? null : v);
  };
  return crypto.createHash('sha256').update(stable(value)).digest('hex');
}

module.exports = {
  Checker,
  isValidClabe,
  maskClabe,
  requestHash,
  UUID_RE,
  PHONE_RE,
  EMAIL_RE,
  ICON_RE,
  MAX_CENTS,
};
