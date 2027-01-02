// Builds the shared "full bootstrap payload" shape returned by both
// GET /api/bootstrap and PUT /api/profiles/active.
import { SETTINGS_KEYS, mapSettingsRows } from './settings.js';
import { getMonthPayload } from './months.js';
import { serializeProfile } from './profiles.js';
import { listFundsWithBalance } from './funds.js';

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

/**
 * @param {object} executor
 * @param {object} [options]
 * @param {string} [options.profileId]
 * @param {string} [options.monthKey]
 */
export async function buildBootstrapPayload(executor, { profileId, monthKey } = {}) {
  const settingsRows = await executor.many(
    'SELECT key, value FROM settings WHERE key = ANY($1)',
    [SETTINGS_KEYS]
  );
  const settings = mapSettingsRows(settingsRows);
  const activeProfileId = profileId || settings.activeProfile;

  const categoryRows = activeProfileId
    ? await executor.many(
        'SELECT * FROM categories WHERE profile_id = $1 ORDER BY created_at ASC',
        [activeProfileId]
      )
    : [];
  const profileRows = await executor.many(
    'SELECT * FROM budget_profiles WHERE archived = FALSE ORDER BY created_at ASC'
  );
  const funds = activeProfileId ? await listFundsWithBalance(executor, activeProfileId) : [];

  const effectiveMonthKey = monthKey || settings.activeMonth;
  const month =
    effectiveMonthKey && activeProfileId
      ? await getMonthPayload(activeProfileId, effectiveMonthKey, executor)
      : null;

  return {
    settings,
    profiles: profileRows.map(serializeProfile),
    categories: categoryRows.map(serializeCategory),
    funds,
    month,
  };
}
