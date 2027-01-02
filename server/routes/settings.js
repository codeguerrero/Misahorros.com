// GET/PUT /api/settings — key/value settings table. PUT never touches the
// `months` table, so it can never materialize a month.
import { Hono } from 'hono';
import { badRequest } from '../errors.js';
import { readJsonBody } from '../utils.js';
import { SETTINGS_KEYS, mapSettingsRows } from '../services/settings.js';

const router = new Hono();

async function readSettings(executor) {
  const rows = await executor.many('SELECT key, value FROM settings WHERE key = ANY($1)', [SETTINGS_KEYS]);
  return mapSettingsRows(rows);
}

router.get('/', async (c) => {
  const db = c.get('db');
  return c.json(await readSettings(db));
});

router.put('/', async (c) => {
  const db = c.get('db');
  const { currency, activeMonth, activeProfile } = await readJsonBody(c);

  if (activeProfile !== undefined) {
    throw badRequest('activeProfile cannot be set via PUT /api/settings; use PUT /api/profiles/active', 'activeProfile');
  }

  const updates = [];
  if (currency !== undefined) {
    updates.push({ key: 'currency', value: String(currency) });
  }
  if (activeMonth !== undefined) {
    updates.push({ key: 'active_month', value: activeMonth === null ? null : String(activeMonth) });
  }

  if (updates.length) {
    await db.transaction(async (trx) => {
      for (const row of updates) {
        await trx.query(
          `INSERT INTO settings (key, value)
           VALUES ($1, $2)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
          [row.key, row.value]
        );
      }
    });
  }

  return c.json(await readSettings(db));
});

export default router;
