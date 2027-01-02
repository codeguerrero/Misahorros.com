// Fund balance aggregation + the archive guard (design.md "Query Rewrites:
// server/services/funds.js", "Decision: archiving a fund with a nonzero
// balance is refused with 409 fund_has_balance"). A fund's balance is
// SUM(deposits) - SUM(withdrawals) computed at read time — never stored.
import { conflict, notFound } from '../errors.js';

export function serializeFund(row) {
  return {
    id: row.id,
    name: row.name,
    archived: row.archived,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    balance: Number(row.balance),
  };
}

export function serializeFundMovement(row) {
  return {
    id: row.id,
    fundId: row.fund_id,
    type: row.type,
    amount: Number(row.amount),
    note: row.note,
    date: row.date instanceof Date ? row.date.toISOString() : row.date,
    monthKey: row.month_key,
  };
}

/**
 * Lists a profile's funds with their derived balance.
 *
 * @param {object} executor
 * @param {string} profileId
 * @param {{ includeArchived?: boolean }} [options]
 */
export async function listFundsWithBalance(executor, profileId, { includeArchived = false } = {}) {
  const rows = await executor.many(
    `SELECT f.id, f.name, f.archived, f.created_at,
            COALESCE(SUM(CASE WHEN m.type = 'deposit'    THEN m.amount ELSE 0 END), 0)
          - COALESCE(SUM(CASE WHEN m.type = 'withdrawal' THEN m.amount ELSE 0 END), 0) AS balance
     FROM funds f
     LEFT JOIN fund_movements m
            ON m.fund_id    = f.id
           AND m.profile_id = f.profile_id
     WHERE f.profile_id = $1
       AND ($2::boolean OR f.archived = FALSE)
     GROUP BY f.id, f.name, f.archived, f.created_at
     ORDER BY f.created_at ASC`,
    [profileId, includeArchived]
  );
  return rows.map(serializeFund);
}

/**
 * Single-fund balance for the archive and insufficient-funds guards. MUST
 * be called with the same transaction/executor that already holds
 * `FOR UPDATE` on the `funds` row, so the read is locked-safe.
 *
 * @param {object} executor
 * @param {string} profileId
 * @param {string} fundId
 * @returns {Promise<number>}
 */
export async function computeFundBalance(executor, profileId, fundId) {
  const row = await executor.one(
    `SELECT COALESCE(SUM(CASE WHEN type = 'deposit'    THEN amount ELSE 0 END), 0)
          - COALESCE(SUM(CASE WHEN type = 'withdrawal' THEN amount ELSE 0 END), 0) AS balance
     FROM fund_movements
     WHERE profile_id = $1 AND fund_id = $2`,
    [profileId, fundId]
  );
  return Number(row.balance);
}

/**
 * Archives fund `id` inside one transaction, taking `FOR UPDATE` on the
 * fund row to serialize against concurrent movement inserts.
 *
 * @param {object} db
 * @param {string} profileId
 * @param {string} id
 * @returns {Promise<void>}
 */
export async function archiveFund(db, profileId, id) {
  await db.transaction(async (trx) => {
    const fund = await trx.one(
      'SELECT * FROM funds WHERE id = $1 AND profile_id = $2 FOR UPDATE',
      [id, profileId]
    );
    if (!fund) throw notFound(`Fund ${id} not found`);

    const balance = await computeFundBalance(trx, profileId, id);
    if (balance !== 0) {
      throw conflict(
        `Este fondo todavía tiene saldo (${balance}). Retira el saldo completo antes de archivarlo.`,
        'fund_has_balance'
      );
    }
    await trx.query('UPDATE funds SET archived = TRUE WHERE id = $1 AND profile_id = $2', [id, profileId]);
  });
}
