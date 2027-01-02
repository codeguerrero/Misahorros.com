// GET/POST /api/funds, PATCH/DELETE /api/funds/{id}, GET/POST
// /api/funds/{id}/movements.
import { Hono } from 'hono';
import { badRequest, conflict, notFound } from '../errors.js';
import { generateId, readJsonBody } from '../utils.js';
import { materializeMonth, monthKeyFromDate, startOfDayInTz } from '../services/months.js';
import { archiveFund, computeFundBalance, listFundsWithBalance, serializeFund, serializeFundMovement } from '../services/funds.js';

const router = new Hono();

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MOVEMENT_TYPES = ['deposit', 'withdrawal'];
const DEFAULT_MOVEMENTS_LIMIT = 50;
const MAX_MOVEMENTS_LIMIT = 200;

function parseMovementDate(date, tz) {
  if (!date) return new Date();
  const d = DATE_ONLY_RE.test(date) ? startOfDayInTz(date, tz) : new Date(date);
  if (Number.isNaN(d.getTime())) {
    throw badRequest('date is invalid', 'date');
  }
  return d;
}

async function findDuplicateLiveName(executor, profileId, name, excludeId) {
  if (excludeId) {
    return executor.one(
      `SELECT id FROM funds
       WHERE profile_id = $1
         AND archived = FALSE
         AND lower(btrim(name)) = lower(btrim($2))
         AND id <> $3
       LIMIT 1`,
      [profileId, name, excludeId]
    );
  }
  return executor.one(
    `SELECT id FROM funds
     WHERE profile_id = $1
       AND archived = FALSE
       AND lower(btrim(name)) = lower(btrim($2))
     LIMIT 1`,
    [profileId, name]
  );
}

router.get('/', async (c) => {
  const db = c.get('db');
  const profileId = c.get('profileId');
  const includeArchived = c.req.query('includeArchived') === '1';
  const funds = await listFundsWithBalance(db, profileId, { includeArchived });
  return c.json(funds);
});

router.post('/', async (c) => {
  const db = c.get('db');
  const profileId = c.get('profileId');
  const { id, name } = await readJsonBody(c);
  if (!name || !String(name).trim()) {
    throw badRequest('name is required', 'name');
  }
  const trimmedName = String(name).trim();
  const fundId = id || generateId('fnd');

  const duplicate = await findDuplicateLiveName(db, profileId, trimmedName);
  if (duplicate) {
    throw conflict(`A live fund named "${trimmedName}" already exists`, 'duplicate_name');
  }

  const row = await db.one(
    `INSERT INTO funds (id, profile_id, name, archived)
     VALUES ($1, $2, $3, FALSE)
     RETURNING *`,
    [fundId, profileId, trimmedName]
  );

  return c.json(serializeFund({ ...row, balance: 0 }), 201);
});

router.patch('/:id', async (c) => {
  const db = c.get('db');
  const profileId = c.get('profileId');
  const id = c.req.param('id');
  const { name } = await readJsonBody(c);

  const existing = await db.one('SELECT * FROM funds WHERE id = $1 AND profile_id = $2', [id, profileId]);
  if (!existing) throw notFound(`Fund ${id} not found`);

  if (name === undefined) {
    const balance = await computeFundBalance(db, profileId, id);
    return c.json(serializeFund({ ...existing, balance }));
  }

  if (!String(name).trim()) throw badRequest('name cannot be blank', 'name');
  const trimmedName = String(name).trim();

  const duplicate = await findDuplicateLiveName(db, profileId, trimmedName, id);
  if (duplicate) {
    throw conflict(`A live fund named "${trimmedName}" already exists`, 'duplicate_name');
  }

  const updated = await db.one(
    'UPDATE funds SET name = $1 WHERE id = $2 AND profile_id = $3 RETURNING *',
    [trimmedName, id, profileId]
  );
  const balance = await computeFundBalance(db, profileId, id);
  return c.json(serializeFund({ ...updated, balance }));
});

router.delete('/:id', async (c) => {
  const db = c.get('db');
  const profileId = c.get('profileId');
  await archiveFund(db, profileId, c.req.param('id'));
  return c.body(null, 204);
});

router.get('/:id/movements', async (c) => {
  const db = c.get('db');
  const profileId = c.get('profileId');
  const id = c.req.param('id');

  const fund = await db.one('SELECT id FROM funds WHERE id = $1 AND profile_id = $2', [id, profileId]);
  if (!fund) throw notFound(`Fund ${id} not found`);

  let limit = DEFAULT_MOVEMENTS_LIMIT;
  const rawLimit = c.req.query('limit');
  if (rawLimit !== undefined) {
    const parsed = Number(rawLimit);
    if (!Number.isNaN(parsed) && parsed > 0) {
      limit = Math.min(Math.trunc(parsed), MAX_MOVEMENTS_LIMIT);
    }
  }

  const rows = await db.many(
    `SELECT * FROM fund_movements
     WHERE profile_id = $1 AND fund_id = $2
     ORDER BY date DESC, id DESC
     LIMIT $3`,
    [profileId, id, limit]
  );

  return c.json(rows.map(serializeFundMovement));
});

router.post('/:id/movements', async (c) => {
  const db = c.get('db');
  const profileId = c.get('profileId');
  const appTz = c.get('appTz');
  const id = c.req.param('id');
  const { id: movementId, type, amount, note, date } = await readJsonBody(c);

  if (!MOVEMENT_TYPES.includes(type)) {
    throw badRequest(`type must be one of: ${MOVEMENT_TYPES.join(', ')}`, 'type');
  }
  if (amount === undefined || amount === null || Number.isNaN(Number(amount)) || Number(amount) <= 0) {
    throw badRequest('amount must be a positive number', 'amount');
  }

  const movementDate = parseMovementDate(date, appTz);
  const monthKey = monthKeyFromDate(movementDate, appTz);

  const result = await db.transaction(async (trx) => {
    const fund = await trx.one(
      'SELECT * FROM funds WHERE id = $1 AND profile_id = $2 FOR UPDATE',
      [id, profileId]
    );
    if (!fund) throw notFound(`Fund ${id} not found`);
    if (fund.archived) {
      throw conflict('Este fondo está archivado y no acepta nuevos movimientos.', 'fund_archived');
    }

    if (type === 'withdrawal') {
      const balance = await computeFundBalance(trx, profileId, id);
      if (balance < Number(amount)) {
        throw conflict(`Saldo insuficiente (${balance}) para retirar ${amount}.`, 'insufficient_funds');
      }
    }

    await materializeMonth(trx, profileId, monthKey);

    const inserted = await trx.one(
      `INSERT INTO fund_movements (id, profile_id, fund_id, month_key, type, amount, note, date)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        movementId || generateId('fmv'),
        profileId,
        id,
        monthKey,
        type,
        Number(amount),
        note ? String(note).trim() : '',
        movementDate,
      ]
    );

    const balance = await computeFundBalance(trx, profileId, id);
    return { movement: inserted, balance };
  });

  return c.json({ movement: serializeFundMovement(result.movement), balance: result.balance }, 201);
});

export default router;
