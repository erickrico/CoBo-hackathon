'use strict';

const db = require('../db');
const { Checker, ICON_RE, UUID_RE } = require('../validate');
const { AppError, err, isUniqueViolation } = require('../errors');
const { iso } = require('../views');

const CATEGORY_COLS = 'id, user_id, name, icon, archived_at, sort_order, created_at, updated_at';
const categoryView = (r, count = 0) => ({ id: r.id, name: r.name, icon: r.icon, archived: r.archived_at != null,
  productCount: count, sortOrder: r.sort_order ?? 0, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at) });

function parsePage(c) {
  const limit = c.int('limit', { optional: true, min: 1, max: 500 }) || 100;
  const offset = c.int('offset', { optional: true, min: 0, max: 10000000 }) || 0;
  const query = c.str('query', { optional: true, max: 80 });
  // PostgreSQL LIKE escaping makes %, _ and backslash literal search text.
  const pattern = query ? `%${query.replace(/[\\%_]/g, '\\$&')}%` : null;
  return { limit, offset, pattern };
}

const pageMeta = (rows, p) => ({ categoryPagingVersion: 1, hasMore: rows.length > p.limit,
  nextOffset: rows.length > p.limit ? p.offset + p.limit : null });

async function activeCategory(d, userId, id) {
  const row = await db.selectOne(d, 'categories', CATEGORY_COLS, (q) => q.eq('user_id', userId).eq('id', id).is('archived_at', null));
  if (!row) throw err.validation({ categoryId: 'must be an active category owned by you' });
  return row;
}

function categoryError(e) {
  if (isUniqueViolation(e)) return err.validation({ name: 'an active category already has this name' });
  if (/COBO_CATEGORY_IN_USE/.test(e.message)) return new AppError(409, 'CATEGORY_IN_USE', 'Reasigna los productos activos antes de archivar la categoría.');
  if (/COBO_CATEGORY_ORDER_STALE/.test(e.message)) return err.categoryOrderStale();
  if (/COBO_CATEGORY_UNAVAILABLE/.test(e.message)) return err.validation({ categoryId: 'must be an active category owned by you' });
  return e;
}

async function counts(d, userId, ids) {
  if (!ids.length) return new Map();
  const rows = await db.select(d, 'product_category_counts', 'category_id, product_count', (q) => q.eq('user_id', userId).in('category_id', ids).limit(ids.length));
  return new Map(rows.map((r) => [r.category_id, r.product_count]));
}

async function listCategories({ deps, auth, input }) {
  const c = new Checker(input);
  const p = parsePage(c);
  const includeArchived = c.bool('includeArchived', { optional: true, dflt: false });
  c.done();
  const rows = await db.select(deps.db, 'categories', CATEGORY_COLS, (q) => {
    let b = q.eq('user_id', auth.userId);
    if (!includeArchived) b = b.is('archived_at', null);
    if (p.pattern) b = b.ilike('name', p.pattern);
    return b.order('sort_order').order('name').order('id').offset(p.offset).limit(p.limit + 1);
  });
  const page = rows.slice(0, p.limit);
  const [byId, uncategorized] = await Promise.all([
    counts(deps.db, auth.userId, page.map((r) => r.id)),
    db.selectOne(deps.db, 'product_category_counts', 'product_count', (q) => q.eq('user_id', auth.userId).is('category_id', null)),
  ]);
  return { categories: page.map((r) => categoryView(r, byId.get(r.id) || 0)), uncategorizedCount: uncategorized?.product_count || 0, ...pageMeta(rows, p) };
}

async function upsertCategory({ deps, auth, input }) {
  const c = new Checker(input);
  c.uuid('id', { optional: true });
  c.str('name', { min: 1, max: 80 });
  if (c.input.icon != null) c.match('icon', ICON_RE, 'invalid icon key');
  const p = c.done();
  const values = { name: p.name, ...(p.icon ? { icon: p.icon } : {}) };
  try {
    const row = p.id
      ? (await db.update(deps.db, 'categories', values, (q) => q.eq('id', p.id).eq('user_id', auth.userId).is('archived_at', null)))[0]
      : await db.insertOne(deps.db, 'categories', { ...values, user_id: auth.userId, sort_order: await nextSortOrder(deps.db, auth.userId) });
    if (!row) throw err.notFound('category');
    return { category: categoryView(row, (await counts(deps.db, auth.userId, [row.id])).get(row.id) || 0) };
  } catch (e) { throw categoryError(e); }
}

/** New categories go last in the merchant's order. */
async function nextSortOrder(d, userId) {
  const last = await db.selectOne(d, 'categories', 'sort_order', (q) => q.eq('user_id', userId).is('archived_at', null).order('sort_order', { ascending: false }).limit(1));
  return last ? last.sort_order + 1 : 0;
}

const MAX_REORDER = 500;

/**
 * `categories-reorder {ids}`: ids is the caller's FULL active category list in the new order. Validated against
 * the owner's active rows before any write; then one UPDATE (one transaction) orders every row through the
 * reorder trigger. A list that is partial, foreign, duplicated or stale changes nothing (400 / 409).
 */
async function reorderCategories({ deps, auth, input }) {
  const c = new Checker(input);
  const ids = c.input.ids;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_REORDER
      || ids.some((id) => typeof id !== 'string' || !UUID_RE.test(id))) c.fail('ids', `1 to ${MAX_REORDER} UUIDs`);
  c.done();
  const ordered = ids.map((id) => id.toLowerCase());
  if (new Set(ordered).size !== ordered.length) throw err.validation({ ids: 'must not repeat' });
  const active = await db.select(deps.db, 'categories', 'id', (q) => q.eq('user_id', auth.userId).is('archived_at', null).limit(MAX_REORDER + 1));
  const owned = new Set(active.map((r) => r.id));
  if (active.length !== ordered.length || ordered.some((id) => !owned.has(id))) throw err.categoryOrderStale();
  try {
    await db.update(deps.db, 'categories', { reorder_ids: ordered },
      (q) => q.eq('user_id', auth.userId).is('archived_at', null));
  } catch (e) { throw categoryError(e); }
  return listCategories({ deps, auth, input: { limit: MAX_REORDER } });
}

async function archiveCategory({ deps, auth, input }) {
  const c = new Checker(input);
  c.uuid('id');
  c.bool('archived', { optional: true, dflt: true });
  const p = c.done();
  try {
    const row = (await db.update(deps.db, 'categories', { archived_at: p.archived ? deps.now().toISOString() : null },
      (q) => q.eq('id', p.id).eq('user_id', auth.userId)))[0];
    if (!row) throw err.notFound('category');
    return { category: categoryView(row, (await counts(deps.db, auth.userId, [row.id])).get(row.id) || 0) };
  } catch (e) { throw categoryError(e); }
}

module.exports = { listCategories, upsertCategory, reorderCategories, archiveCategory, activeCategory, categoryError, parsePage, pageMeta };
