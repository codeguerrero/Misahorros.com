// POST/PUT/DELETE /api/transactions. `month_key` is ALWAYS computed
// server-side from the transaction's own `date` via `monthKeyFromDate`.
import { Hono } from 'hono';
import { badRequest, notFound } from '../errors.js';
import { generateId, readJsonBody } from '../utils.js';
import { materializeMonth, monthKeyFromDate, startOfDayInTz } from '../services/months.js';

const router = new Hono();
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

function serializeTransaction(row) {
  return {
    id: row.id,
    categoryId: row.category_id,
    amount: Number(row.amount),
    note: row.note,
    date: row.date instanceof Date ? row.date.toISOString() : row.date,
    monthKey: row.month_key,
  };
}

function parseDate(date, tz) {
  if (!date) return new Date();
  const d = DATE_ONLY_RE.test(date) ? startOfDayInTz(date, tz) : new Date(date);
  if (Number.isNaN(d.getTime())) {
    throw badRequest('date is invalid', 'date');
  }
  return d;
}

router.post('/', async (c) => {
  const db = c.get('db');
  const profileId = c.get('profileId');
  const appTz = c.get('appTz');
  const { id, categoryId, amount, note, date } = await readJsonBody(c);

  if (amount === undefined || amount === null || Number.isNaN(Number(amount))) {
    throw badRequest('amount is required', 'amount');
  }
  if (Number(amount) < 0) {
    throw badRequest('amount must not be negative', 'amount');
  }
  if (!categoryId) {
    throw badRequest('categoryId is required', 'categoryId');
  }

  const txnDate = parseDate(date, appTz);
  const monthKey = monthKeyFromDate(txnDate, appTz);
  const txnId = id || generateId('txn');

  const row = await db.transaction(async (trx) => {
    const category = await trx.one(
      'SELECT id FROM categories WHERE id = $1 AND profile_id = $2',
      [categoryId, profileId]
    );
    if (!category) throw badRequest(`Unknown category: ${categoryId}`, 'categoryId');

    await materializeMonth(trx, profileId, monthKey);

    return trx.one(
      `INSERT INTO transactions (id, profile_id, month_key, category_id, amount, note, date)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [txnId, profileId, monthKey, categoryId, Number(amount), note ? String(note).trim() : '', txnDate]
    );
  });

  return c.json(serializeTransaction(row), 201);
});

router.put('/:id', async (c) => {
  const db = c.get('db');
  const profileId = c.get('profileId');
  const appTz = c.get('appTz');
  const id = c.req.param('id');
  const { categoryId, amount, note, date } = await readJsonBody(c);

  const existing = await db.one(
    'SELECT * FROM transactions WHERE id = $1 AND profile_id = $2',
    [id, profileId]
  );
  if (!existing) throw notFound(`Transaction ${id} not found`);

  if (amount !== undefined) {
    if (amount === null || Number.isNaN(Number(amount))) throw badRequest('amount is invalid', 'amount');
    if (Number(amount) < 0) throw badRequest('amount must not be negative', 'amount');
  }

  const updates = {};
  if (amount !== undefined) updates.amount = Number(amount);
  if (note !== undefined) updates.note = String(note).trim();
  if (date !== undefined) {
    const txnDate = parseDate(date, appTz);
    updates.date = txnDate;
    updates.month_key = monthKeyFromDate(txnDate, appTz);
  }

  const row = await db.transaction(async (trx) => {
    if (categoryId !== undefined) {
      const category = await trx.one(
        'SELECT id FROM categories WHERE id = $1 AND profile_id = $2',
        [categoryId, profileId]
      );
      if (!category) throw badRequest(`Unknown category: ${categoryId}`, 'categoryId');
      updates.category_id = categoryId;
    }

    if (updates.month_key) {
      await materializeMonth(trx, profileId, updates.month_key);
    }

    const entries = Object.entries(updates);
    if (!entries.length) return existing;

    const setClauses = entries.map(([col], i) => `${col} = $${i + 1}`);
    const params = [...entries.map(([, val]) => val), id, profileId];
    return trx.one(
      `UPDATE transactions
       SET ${setClauses.join(', ')}
       WHERE id = $${entries.length + 1} AND profile_id = $${entries.length + 2}
       RETURNING *`,
      params
    );
  });

  return c.json(serializeTransaction(row));
});

router.delete('/:id', async (c) => {
  const db = c.get('db');
  const profileId = c.get('profileId');
  const id = c.req.param('id');
  const res = await db.query('DELETE FROM transactions WHERE id = $1 AND profile_id = $2', [id, profileId]);
  if (!res.rowCount) throw notFound(`Transaction ${id} not found`);
  return c.body(null, 204);
});

export default router;
