// GET/POST /api/categories, PATCH /api/categories/{id}. `budget`+`monthKey`
// on create/update are applied atomically with materializing the month.
import { Hono } from 'hono';
import { badRequest, notFound } from '../errors.js';
import { generateId, readJsonBody } from '../utils.js';
import { materializeMonth } from '../services/months.js';

const router = new Hono();

function serializeCategory(row) {
  return {
    id: row.id,
    name: row.name,
    icon: row.icon,
    color: row.color,
    archived: row.archived,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

async function applyBudget(trx, { profileId, categoryId, budget, monthKey }) {
  if (budget == null || !monthKey) return;
  await materializeMonth(trx, profileId, monthKey);
  await trx.query(
    `INSERT INTO category_budgets (profile_id, month_key, category_id, amount)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (profile_id, month_key, category_id)
     DO UPDATE SET amount = EXCLUDED.amount`,
    [profileId, monthKey, categoryId, Number(budget) || 0]
  );
}

router.get('/', async (c) => {
  const db = c.get('db');
  const profileId = c.get('profileId');
  const rows = await db.many(
    'SELECT * FROM categories WHERE profile_id = $1 ORDER BY created_at ASC',
    [profileId]
  );
  return c.json(rows.map(serializeCategory));
});

router.post('/', async (c) => {
  const db = c.get('db');
  const profileId = c.get('profileId');
  const { id, name, icon, color, budget, monthKey } = await readJsonBody(c);
  if (!name || !String(name).trim()) {
    throw badRequest('name is required', 'name');
  }
  const categoryId = id || generateId('cat');

  const row = await db.transaction(async (trx) => {
    const inserted = await trx.one(
      `INSERT INTO categories (id, profile_id, name, icon, color, archived)
       VALUES ($1, $2, $3, $4, $5, FALSE)
       RETURNING *`,
      [
        categoryId,
        profileId,
        String(name).trim(),
        icon ? String(icon).trim() : '💸',
        color || '#4F8EF7',
      ]
    );

    await applyBudget(trx, { profileId, categoryId, budget, monthKey });

    return inserted;
  });

  return c.json(serializeCategory(row), 201);
});

router.patch('/:id', async (c) => {
  const db = c.get('db');
  const profileId = c.get('profileId');
  const id = c.req.param('id');
  const { name, icon, color, archived, budget, monthKey } = await readJsonBody(c);

  const existing = await db.one(
    'SELECT * FROM categories WHERE id = $1 AND profile_id = $2',
    [id, profileId]
  );
  if (!existing) throw notFound(`Category ${id} not found`);

  const setClauses = [];
  const params = [];
  if (name !== undefined) {
    if (!String(name).trim()) throw badRequest('name cannot be blank', 'name');
    params.push(String(name).trim());
    setClauses.push(`name = $${params.length}`);
  }
  if (icon !== undefined) {
    params.push(String(icon).trim() || existing.icon);
    setClauses.push(`icon = $${params.length}`);
  }
  if (color !== undefined) {
    params.push(color);
    setClauses.push(`color = $${params.length}`);
  }
  if (archived !== undefined) {
    params.push(Boolean(archived));
    setClauses.push(`archived = $${params.length}`);
  }

  const row = await db.transaction(async (trx) => {
    let updated = existing;
    if (setClauses.length) {
      params.push(id, profileId);
      const idIdx = params.length - 1;
      const profIdx = params.length;
      updated = await trx.one(
        `UPDATE categories SET ${setClauses.join(', ')}
         WHERE id = $${idIdx} AND profile_id = $${profIdx}
         RETURNING *`,
        params
      );
    }

    await applyBudget(trx, { profileId, categoryId: id, budget, monthKey });

    return updated;
  });

  return c.json(serializeCategory(row));
});

export default router;
