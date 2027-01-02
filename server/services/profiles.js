// Profile resolution + invariants (design.md "Enforcement at the router
// mount point, not inside handlers", "Deletion is archival, and at least
// one unarchived profile must always exist").
import { conflict, internalError, notFound } from '../errors.js';

/**
 * Serializes a `budget_profiles` row into the response shape shared by
 * `server/routes/profiles.js` (list/create/rename) and
 * `server/services/bootstrap.js` (the `profiles` array in every
 * bootstrap-shaped payload) — one shape, one place to keep it correct.
 *
 * @param {object} row
 */
export function serializeProfile(row) {
  return {
    id: row.id,
    name: row.name,
    archived: row.archived,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

/**
 * Hono middleware: resolves the active profile from `settings.active_profile`
 * and stores it on `c.set('profileId', ...)` — the single enforcement point
 * for every scoped route.
 */
export async function requireActiveProfile(c, next) {
  const db = c.get('db');
  const row = await db.one('SELECT value FROM settings WHERE key = $1', ['active_profile']);
  if (!row || !row.value) {
    throw internalError('settings.active_profile is not set — has migration 002 run?');
  }
  c.set('profileId', row.value);
  await next();
}

/**
 * Archives profile `id` inside one transaction, enforcing both invariants:
 *   1. `409 last_profile` — the last unarchived profile cannot be archived.
 *   2. `409 profile_is_active` — the currently active profile cannot be
 *      archived while 2+ live profiles exist; switch first.
 *
 * `FOR UPDATE` on the live set is what makes "at least one" hold under
 * two concurrent archive requests.
 *
 * @param {object} db
 * @param {string} id
 * @returns {Promise<void>}
 */
export async function archiveProfile(db, id) {
  await db.transaction(async (trx) => {
    const target = await trx.one('SELECT * FROM budget_profiles WHERE id = $1', [id]);
    if (!target) throw notFound(`Profile ${id} not found`);

    if (!target.archived) {
      const live = await trx.many('SELECT id FROM budget_profiles WHERE archived = FALSE FOR UPDATE');
      if (live.length <= 1) {
        throw conflict('At least one budget profile must remain unarchived.', 'last_profile');
      }
    }

    const active = await trx.one('SELECT value FROM settings WHERE key = $1', ['active_profile']);
    if (active?.value === id) {
      throw conflict('Cannot archive the active profile. Switch to a different profile first.', 'profile_is_active');
    }

    await trx.query('UPDATE budget_profiles SET archived = TRUE WHERE id = $1', [id]);
  });
}
