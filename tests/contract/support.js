// Shared helpers for contract tests. Uses a Knex + pg connection against
// the ephemeral test Postgres started by `tests/contract/global-setup.js`
// so `server/db.js` remains 100% Cloudflare Workers / Neon serverless.
import knex from 'knex';
import pg from 'pg';
import knexConfig from '../../knexfile.js';

pg.types.setTypeParser(1700, parseFloat);

export const db = knex(knexConfig);

export const DEFAULT_PROFILE_ID = 'prof_default';
export const DEFAULT_PROFILE_NAME = 'General';

export async function resetDb() {
  await db.raw(
    'TRUNCATE TABLE fund_movements, funds, transactions, category_budgets, months, categories, settings, budget_profiles RESTART IDENTITY CASCADE'
  );
  await db('budget_profiles').insert({ id: DEFAULT_PROFILE_ID, name: DEFAULT_PROFILE_NAME });
  await db('settings').insert({ key: 'active_profile', value: DEFAULT_PROFILE_ID });
}

export async function closeDb() {
  await db.destroy();
}

export async function monthsRowCount() {
  const { rows } = await db.raw('SELECT count(*)::int AS count FROM months');
  return rows[0].count;
}

export async function insertCategory(overrides = {}) {
  const row = {
    id: overrides.id || `cat_${Math.random().toString(16).slice(2, 10)}`,
    profile_id: overrides.profileId || DEFAULT_PROFILE_ID,
    name: overrides.name || 'Groceries',
    icon: overrides.icon || '🛒',
    color: overrides.color || '#4F8EF7',
    archived: overrides.archived || false,
  };
  await db('categories').insert(row);
  return row;
}

export async function setActiveProfile(profileId) {
  await db('settings').where({ key: 'active_profile' }).update({ value: profileId });
}
