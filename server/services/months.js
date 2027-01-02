// Single home for month derivation and materialization (design.md
// "months row is required, but only writes create it" and "month_key
// computed server-side from date in a configured timezone"). Every query
// here is scoped by `profileId`: the server never trusts a client-supplied
// profile.

const DEFAULT_TZ = 'America/Caracas';

/**
 * Computes the `YYYY-MM` bucket a date falls into, in the given IANA
 * timezone. Clients never supply `month_key` directly — it is always
 * derived here, from the record's own `date` (Bug Fix B).
 *
 * @param {Date|string|number} date
 * @param {string} [tz] defaults to `America/Caracas`
 * @returns {string} e.g. "2026-05"
 */
export function monthKeyFromDate(date, tz = DEFAULT_TZ) {
  const d = date instanceof Date ? date : new Date(date);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(d);
  const year = parts.find((p) => p.type === 'year').value;
  const month = parts.find((p) => p.type === 'month').value;
  return `${year}-${month}`;
}

/**
 * Converts a bare "YYYY-MM-DD" (no time-of-day) into the UTC instant for
 * midnight of that calendar day in `tz`.
 *
 * @param {string} dateOnly "YYYY-MM-DD"
 * @param {string} [tz] defaults to `America/Caracas`
 * @returns {Date}
 */
export function startOfDayInTz(dateOnly, tz = DEFAULT_TZ) {
  const [year, month, day] = dateOnly.split('-').map(Number);
  const utcGuess = Date.UTC(year, month - 1, day);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(utcGuess);
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  const hour = get('hour') % 24; // Intl can report midnight as "24"
  const asUtcIfGuessWereLocal = Date.UTC(get('year'), get('month') - 1, get('day'), hour, get('minute'), get('second'));
  const offsetMs = asUtcIfGuessWereLocal - utcGuess;
  return new Date(utcGuess - offsetMs);
}

/**
 * Ensures a `months` row exists for `(profileId, monthKey)`, creating it
 * only if missing. MUST be called with the same transaction as the write
 * that needs it — never from a GET path.
 *
 * @param {object} trx
 * @param {string} profileId
 * @param {string} monthKey
 * @returns {Promise<object>}
 */
export async function materializeMonth(trx, profileId, monthKey) {
  await trx.query(
    `INSERT INTO months (profile_id, month_key)
     VALUES ($1, $2)
     ON CONFLICT (profile_id, month_key) DO NOTHING`,
    [profileId, monthKey]
  );
  return trx.one('SELECT * FROM months WHERE profile_id = $1 AND month_key = $2', [profileId, monthKey]);
}

/**
 * Reads the full month payload WITHOUT ever creating a `months` row
 * (Bug Fix A). Balances are always the query-time aggregate, never stored.
 *
 * @param {string} profileId
 * @param {string} monthKey
 * @param {object} executor
 */
export async function getMonthPayload(profileId, monthKey, executor) {
  const monthRow = await executor.one(
    'SELECT * FROM months WHERE profile_id = $1 AND month_key = $2',
    [profileId, monthKey]
  );
  const materialized = Boolean(monthRow);

  const budgetRows = await executor.many(
    'SELECT category_id, amount FROM category_budgets WHERE profile_id = $1 AND month_key = $2',
    [profileId, monthKey]
  );
  const budgets = {};
  for (const row of budgetRows) {
    budgets[row.category_id] = Number(row.amount);
  }

  const transactionRows = await executor.many(
    `SELECT id, category_id, amount, note, date
     FROM transactions
     WHERE profile_id = $1 AND month_key = $2
     ORDER BY date DESC, id DESC`,
    [profileId, monthKey]
  );
  const transactions = transactionRows.map((row) => ({
    id: row.id,
    categoryId: row.category_id,
    amount: Number(row.amount),
    note: row.note,
    date: row.date instanceof Date ? row.date.toISOString() : row.date,
  }));

  const fundMovementRows = await executor.many(
    `SELECT id, fund_id, type, amount, note, date
     FROM fund_movements
     WHERE profile_id = $1 AND month_key = $2
     ORDER BY date DESC, id DESC`,
    [profileId, monthKey]
  );
  const fundMovements = fundMovementRows.map((row) => ({
    id: row.id,
    fundId: row.fund_id,
    type: row.type,
    amount: Number(row.amount),
    note: row.note,
    date: row.date instanceof Date ? row.date.toISOString() : row.date,
  }));

  let fundDeposits = 0;
  let fundWithdrawals = 0;
  for (const movement of fundMovements) {
    if (movement.type === 'deposit') fundDeposits += movement.amount;
    else fundWithdrawals += movement.amount;
  }

  const categoryRows = await executor.many(
    `SELECT c.id,
            COALESCE(b.amount, 0)                               AS budget,
            COALESCE(SUM(t.amount), 0)                          AS spent,
            COALESCE(b.amount, 0) - COALESCE(SUM(t.amount), 0)  AS remaining
     FROM categories c
     LEFT JOIN category_budgets b
            ON b.category_id = c.id
           AND b.profile_id  = c.profile_id
           AND b.month_key   = $1
     LEFT JOIN transactions t
            ON t.category_id = c.id
           AND t.profile_id  = c.profile_id
           AND t.month_key   = $1
     WHERE c.profile_id = $2
     GROUP BY c.id, b.amount`,
    [monthKey, profileId]
  );

  const categoryTotals = {};
  let totalBudgeted = 0;
  let totalSpent = 0;
  for (const row of categoryRows) {
    const budget = Number(row.budget);
    const spent = Number(row.spent);
    const remaining = Number(row.remaining);
    categoryTotals[row.id] = { budget, spent, remaining };
    totalBudgeted += budget;
    totalSpent += spent;
  }

  const income = {
    amount: monthRow ? Number(monthRow.income_amount) : 0,
    updatedAt:
      monthRow && monthRow.income_updated_at
        ? monthRow.income_updated_at instanceof Date
          ? monthRow.income_updated_at.toISOString()
          : monthRow.income_updated_at
        : null,
  };

  const previousMonth = await executor.one(
    `SELECT month_key
     FROM months
     WHERE profile_id = $1 AND month_key < $2
     ORDER BY month_key DESC
     LIMIT 1`,
    [profileId, monthKey]
  );

  return {
    monthKey,
    materialized,
    income,
    budgets,
    transactions,
    fundMovements,
    totals: {
      income: income.amount,
      totalBudgeted,
      totalSpent,
      fundDeposits,
      fundWithdrawals,
      totalAvailable: income.amount - totalSpent - fundDeposits + fundWithdrawals,
    },
    categoryTotals,
    carryForward: {
      available: !materialized && Boolean(previousMonth),
      sourceMonth: previousMonth ? previousMonth.month_key : null,
    },
  };
}
