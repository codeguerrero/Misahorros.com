// GET /api/months/{k} (side-effect free — Bug Fix A), PUT income, PUT
// budgets/{catId} (both materialize the month), POST carry-forward (409 if
// the month is already materialized).
import { Hono } from 'hono';
import { badRequest, conflict } from '../errors.js';
import { readJsonBody } from '../utils.js';
import { getMonthPayload, materializeMonth } from '../services/months.js';

const router = new Hono();
const MONTH_KEY_RE = /^[0-9]{4}-(0[1-9]|1[0-2])$/;

function assertMonthKey(monthKey) {
  if (!MONTH_KEY_RE.test(monthKey)) {
    throw badRequest(`Invalid month key: ${monthKey}`, 'monthKey');
  }
}

function assertAmount(amount) {
  if (amount === undefined || amount === null || Number.isNaN(Number(amount))) {
    throw badRequest('amount is required', 'amount');
  }
}

router.get('/:monthKey', async (c) => {
  const db = c.get('db');
  const profileId = c.get('profileId');
  const monthKey = c.req.param('monthKey');
  assertMonthKey(monthKey);
  return c.json(await getMonthPayload(profileId, monthKey, db));
});

router.put('/:monthKey/income', async (c) => {
  const db = c.get('db');
  const profileId = c.get('profileId');
  const monthKey = c.req.param('monthKey');
  assertMonthKey(monthKey);
  const { amount } = await readJsonBody(c);
  assertAmount(amount);

  const row = await db.transaction(async (trx) => {
    await materializeMonth(trx, profileId, monthKey);
    return trx.one(
      `UPDATE months
       SET income_amount = $1, income_updated_at = NOW()
       WHERE profile_id = $2 AND month_key = $3
       RETURNING *`,
      [Number(amount), profileId, monthKey]
    );
  });

  return c.json({
    amount: Number(row.income_amount),
    updatedAt: row.income_updated_at instanceof Date ? row.income_updated_at.toISOString() : row.income_updated_at,
  });
});

router.put('/:monthKey/budgets/:categoryId', async (c) => {
  const db = c.get('db');
  const profileId = c.get('profileId');
  const monthKey = c.req.param('monthKey');
  const categoryId = c.req.param('categoryId');
  assertMonthKey(monthKey);
  const { amount } = await readJsonBody(c);
  assertAmount(amount);

  await db.transaction(async (trx) => {
    const category = await trx.one(
      'SELECT id FROM categories WHERE id = $1 AND profile_id = $2',
      [categoryId, profileId]
    );
    if (!category) throw badRequest(`Unknown category: ${categoryId}`, 'categoryId');

    await materializeMonth(trx, profileId, monthKey);
    await trx.query(
      `INSERT INTO category_budgets (profile_id, month_key, category_id, amount)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (profile_id, month_key, category_id)
       DO UPDATE SET amount = EXCLUDED.amount`,
      [profileId, monthKey, categoryId, Number(amount)]
    );
  });

  return c.json({ categoryId, amount: Number(amount) });
});

router.post('/:monthKey/carry-forward', async (c) => {
  const db = c.get('db');
  const profileId = c.get('profileId');
  const monthKey = c.req.param('monthKey');
  assertMonthKey(monthKey);

  const result = await db.transaction(async (trx) => {
    const existing = await trx.one(
      'SELECT month_key FROM months WHERE profile_id = $1 AND month_key = $2',
      [profileId, monthKey]
    );
    if (existing) {
      throw conflict(`Month ${monthKey} is already materialized`);
    }

    const previous = await trx.one(
      `SELECT month_key, income_amount
       FROM months
       WHERE profile_id = $1 AND month_key < $2
       ORDER BY month_key DESC
       LIMIT 1`,
      [profileId, monthKey]
    );

    await materializeMonth(trx, profileId, monthKey);

    if (!previous) {
      return { copiedFrom: null, income: 0, budgetCount: 0 };
    }

    await trx.query(
      `UPDATE months
       SET income_amount = $1, income_updated_at = NOW()
       WHERE profile_id = $2 AND month_key = $3`,
      [previous.income_amount, profileId, monthKey]
    );

    const previousBudgets = await trx.many(
      'SELECT category_id, amount FROM category_budgets WHERE profile_id = $1 AND month_key = $2',
      [profileId, previous.month_key]
    );
    for (const budget of previousBudgets) {
      await trx.query(
        `INSERT INTO category_budgets (profile_id, month_key, category_id, amount)
         VALUES ($1, $2, $3, $4)`,
        [profileId, monthKey, budget.category_id, budget.amount]
      );
    }

    return {
      copiedFrom: previous.month_key,
      income: Number(previous.income_amount),
      budgetCount: previousBudgets.length,
    };
  });

  return c.json(result);
});

export default router;
