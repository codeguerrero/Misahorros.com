// GET/POST/PATCH/DELETE /api/profiles + PUT /api/profiles/active.
import { Hono } from 'hono';
import { badRequest, conflict, notFound } from '../errors.js';
import { generateId, readJsonBody } from '../utils.js';
import { archiveProfile, serializeProfile } from '../services/profiles.js';
import { buildBootstrapPayload } from '../services/bootstrap.js';

const router = new Hono();

async function findDuplicateLiveName(executor, name, excludeId) {
  if (excludeId) {
    return executor.one(
      `SELECT id FROM budget_profiles
       WHERE archived = FALSE
         AND lower(btrim(name)) = lower(btrim($1))
         AND id <> $2
       LIMIT 1`,
      [name, excludeId]
    );
  }
  return executor.one(
    `SELECT id FROM budget_profiles
     WHERE archived = FALSE
       AND lower(btrim(name)) = lower(btrim($1))
     LIMIT 1`,
    [name]
  );
}

router.get('/', async (c) => {
  const db = c.get('db');
  const includeArchived = c.req.query('includeArchived') === '1';
  const rows = includeArchived
    ? await db.many('SELECT * FROM budget_profiles ORDER BY archived ASC, created_at ASC')
    : await db.many('SELECT * FROM budget_profiles WHERE archived = FALSE ORDER BY archived ASC, created_at ASC');
  return c.json(rows.map(serializeProfile));
});

router.post('/', async (c) => {
  const db = c.get('db');
  const { id, name } = await readJsonBody(c);
  if (!name || !String(name).trim()) {
    throw badRequest('name is required', 'name');
  }
  const trimmedName = String(name).trim();
  const profileId = id || generateId('prof');

  const duplicate = await findDuplicateLiveName(db, trimmedName);
  if (duplicate) {
    throw conflict(`A live profile named "${trimmedName}" already exists`, 'duplicate_name');
  }

  const row = await db.one(
    'INSERT INTO budget_profiles (id, name) VALUES ($1, $2) RETURNING *',
    [profileId, trimmedName]
  );
  return c.json(serializeProfile(row), 201);
});

// Registered before /:id so `/active` matches literally.
router.put('/active', async (c) => {
  const db = c.get('db');
  const { profileId } = await readJsonBody(c);
  if (!profileId || typeof profileId !== 'string') {
    throw badRequest('profileId is required', 'profileId');
  }

  const payload = await db.transaction(async (trx) => {
    const profile = await trx.one('SELECT * FROM budget_profiles WHERE id = $1', [profileId]);
    if (!profile) throw notFound(`Profile ${profileId} not found`);
    if (profile.archived) {
      throw conflict('Cannot switch to an archived profile.', 'profile_archived');
    }

    await trx.query(
      `INSERT INTO settings (key, value)
       VALUES ('active_profile', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [profileId]
    );

    return buildBootstrapPayload(trx, { profileId });
  });

  return c.json(payload);
});

router.patch('/:id', async (c) => {
  const db = c.get('db');
  const id = c.req.param('id');
  const { name } = await readJsonBody(c);

  const existing = await db.one('SELECT * FROM budget_profiles WHERE id = $1', [id]);
  if (!existing) throw notFound(`Profile ${id} not found`);

  if (name === undefined) {
    return c.json(serializeProfile(existing));
  }

  if (!String(name).trim()) throw badRequest('name cannot be blank', 'name');
  const trimmedName = String(name).trim();

  const duplicate = await findDuplicateLiveName(db, trimmedName, id);
  if (duplicate) {
    throw conflict(`A live profile named "${trimmedName}" already exists`, 'duplicate_name');
  }

  const updated = await db.one(
    'UPDATE budget_profiles SET name = $1 WHERE id = $2 RETURNING *',
    [trimmedName, id]
  );
  return c.json(serializeProfile(updated));
});

router.delete('/:id', async (c) => {
  const db = c.get('db');
  await archiveProfile(db, c.req.param('id'));
  return c.body(null, 204);
});

export default router;
