// GET /api/import/legacy/status, POST /api/import/legacy — one-time,
// idempotent import of the browser's `budgetpwa_data_v1` shape.
import { Hono } from 'hono';
import { badRequest } from '../errors.js';
import { readJsonBody } from '../utils.js';
import { monthKeyFromDate } from '../services/months.js';

const router = new Hono();
const MONTH_KEY_RE = /^[0-9]{4}-(0[1-9]|1[0-2])$/;
const DEFAULT_PROFILE_ID = 'prof_default';

function validateLegacyPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw badRequest('payload must be an object', 'body');
  }

  if (!Array.isArray(body.categories)) {
    throw badRequest('categories must be an array', 'categories');
  }
  for (const category of body.categories) {
    if (!category || typeof category !== 'object' || Array.isArray(category)) {
      throw badRequest('each category must be an object', 'categories');
    }
    if (typeof category.id !== 'string' || !category.id.trim()) {
      throw badRequest('each category requires a string id', 'categories');
    }
    if (typeof category.name !== 'string' || !category.name.trim()) {
      throw badRequest('each category requires a name', 'categories');
    }
  }

  if (!body.months || typeof body.months !== 'object' || Array.isArray(body.months)) {
    throw badRequest('months must be an object', 'months');
  }
  for (const [monthKey, month] of Object.entries(body.months)) {
    if (!MONTH_KEY_RE.test(monthKey)) {
      throw badRequest(`invalid month key: ${monthKey}`, 'months');
    }
    if (!month || typeof month !== 'object' || Array.isArray(month)) {
      throw badRequest(`month ${monthKey} must be an object`, 'months');
    }
    if (month.income !== undefined) {
      if (typeof month.income !== 'object' || month.income === null || Array.isArray(month.income)) {
        throw badRequest(`month ${monthKey}.income must be an object`, 'months');
      }
      if (month.income.amount !== undefined && Number.isNaN(Number(month.income.amount))) {
        throw badRequest(`month ${monthKey}.income.amount is invalid`, 'months');
      }
    }
    if (month.budgets !== undefined) {
      if (typeof month.budgets !== 'object' || month.budgets === null || Array.isArray(month.budgets)) {
        throw badRequest(`month ${monthKey}.budgets must be an object`, 'months');
      }
      for (const [categoryId, amount] of Object.entries(month.budgets)) {
        if (!categoryId || Number.isNaN(Number(amount))) {
          throw badRequest(`month ${monthKey}.budgets has an invalid entry`, 'months');
        }
      }
    }
    if (month.transactions !== undefined) {
      if (!Array.isArray(month.transactions)) {
        throw badRequest(`month ${monthKey}.transactions must be an array`, 'months');
      }
      for (const txn of month.transactions) {
        if (!txn || typeof txn !== 'object' || Array.isArray(txn)) {
          throw badRequest(`month ${monthKey} has an invalid transaction`, 'months');
        }
        if (typeof txn.id !== 'string' || !txn.id.trim()) {
          throw badRequest(`month ${monthKey} has a transaction with no string id`, 'months');
        }
        if (typeof txn.categoryId !== 'string' || !txn.categoryId.trim()) {
          throw badRequest(`transaction ${txn.id} requires a categoryId`, 'months');
        }
        if (txn.amount === undefined || txn.amount === null || Number.isNaN(Number(txn.amount))) {
          throw badRequest(`transaction ${txn.id} has an invalid amount`, 'months');
        }
        if (!txn.date || Number.isNaN(new Date(txn.date).getTime())) {
          throw badRequest(`transaction ${txn.id} has an invalid date`, 'months');
        }
      }
    }
  }

  if (body.settings !== undefined) {
    if (typeof body.settings !== 'object' || body.settings === null || Array.isArray(body.settings)) {
      throw badRequest('settings must be an object', 'settings');
    }
  }
}

router.get('/legacy/status', async (c) => {
  const db = c.get('db');
  const row = await db.one('SELECT value FROM settings WHERE key = $1', ['legacy_import_at']);
  return c.json({
    imported: Boolean(row && row.value),
    importedAt: row ? row.value : null,
  });
});

router.post('/legacy', async (c) => {
  const db = c.get('db');
  const appTz = c.get('appTz');
  const payload = await readJsonBody(c);
  validateLegacyPayload(payload);

  const result = await db.transaction(async (trx) => {
    const counts = {
      categories: { imported: 0, skipped: 0 },
      months: { imported: 0, skipped: 0 },
      budgets: { imported: 0, skipped: 0 },
      transactions: { imported: 0, skipped: 0 },
    };

    for (const category of payload.categories) {
      const inserted = await trx.one(
        `INSERT INTO categories (id, profile_id, name, icon, color, archived, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::timestamptz, NOW()))
         ON CONFLICT (id) DO NOTHING
         RETURNING id`,
        [
          category.id,
          DEFAULT_PROFILE_ID,
          String(category.name).trim(),
          category.icon ? String(category.icon).trim() : '💸',
          category.color || '#4F8EF7',
          Boolean(category.archived),
          category.createdAt ? new Date(category.createdAt) : null,
        ]
      );
      if (inserted) counts.categories.imported++;
      else counts.categories.skipped++;
    }

    const monthKeysNeeded = new Set(Object.keys(payload.months));
    for (const month of Object.values(payload.months)) {
      for (const txn of month.transactions || []) {
        monthKeysNeeded.add(monthKeyFromDate(new Date(txn.date), appTz));
      }
    }

    for (const monthKey of monthKeysNeeded) {
      const month = payload.months[monthKey];
      const income = month?.income || {};
      const inserted = await trx.one(
        `INSERT INTO months (profile_id, month_key, income_amount, income_updated_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (profile_id, month_key) DO NOTHING
         RETURNING month_key`,
        [
          DEFAULT_PROFILE_ID,
          monthKey,
          Number(income.amount) || 0,
          income.updatedAt ? new Date(income.updatedAt) : null,
        ]
      );
      if (inserted) counts.months.imported++;
      else counts.months.skipped++;
    }

    for (const [monthKey, month] of Object.entries(payload.months)) {
      for (const [categoryId, amount] of Object.entries(month.budgets || {})) {
        const inserted = await trx.one(
          `INSERT INTO category_budgets (profile_id, month_key, category_id, amount)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (profile_id, month_key, category_id) DO NOTHING
           RETURNING category_id`,
          [DEFAULT_PROFILE_ID, monthKey, categoryId, Number(amount) || 0]
        );
        if (inserted) counts.budgets.imported++;
        else counts.budgets.skipped++;
      }
    }

    for (const month of Object.values(payload.months)) {
      for (const txn of month.transactions || []) {
        const txnDate = new Date(txn.date);
        const derivedMonthKey = monthKeyFromDate(txnDate, appTz);
        const inserted = await trx.one(
          `INSERT INTO transactions (id, profile_id, month_key, category_id, amount, note, date)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (id) DO NOTHING
           RETURNING id`,
          [
            txn.id,
            DEFAULT_PROFILE_ID,
            derivedMonthKey,
            txn.categoryId,
            Number(txn.amount),
            txn.note ? String(txn.note).trim() : '',
            txnDate,
          ]
        );
        if (inserted) counts.transactions.imported++;
        else counts.transactions.skipped++;
      }
    }

    const importedAt = new Date().toISOString();
    await trx.query(
      `INSERT INTO settings (key, value)
       VALUES ('legacy_import_at', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [importedAt]
    );

    return { counts, importedAt };
  });

  return c.json({
    imported: {
      categories: result.counts.categories.imported,
      months: result.counts.months.imported,
      budgets: result.counts.budgets.imported,
      transactions: result.counts.transactions.imported,
    },
    skipped: {
      categories: result.counts.categories.skipped,
      months: result.counts.months.skipped,
      budgets: result.counts.budgets.skipped,
      transactions: result.counts.transactions.skipped,
    },
    importedAt: result.importedAt,
  });
});

export default router;
