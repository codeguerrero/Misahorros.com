import { Pool, neonConfig, types } from '@neondatabase/serverless';

// Use HTTP fetch for single-shot queries (faster on Cloudflare Workers —
// avoids a WebSocket handshake for reads), while `pool.connect()` still uses
// WebSockets for interactive transactions (BEGIN/FOR UPDATE/COMMIT).
neonConfig.poolQueryViaFetch = true;

// Postgres NUMERIC (OID 1700) is returned as a string by default to avoid
// float-precision surprises. This app treats money as plain JS numbers
// throughout (client and server), so parse NUMERIC to a float here, once,
// globally — otherwise every amount reaches JSON as `"12.00"` and breaks
// render.js's arithmetic.
types.setTypeParser(1700, parseFloat);

function wrapClient(client) {
  return {
    async query(sql, params = []) {
      return client.query(sql, params);
    },
    async one(sql, params = []) {
      const { rows } = await client.query(sql, params);
      return rows[0] ?? null;
    },
    async many(sql, params = []) {
      const { rows } = await client.query(sql, params);
      return rows;
    },
  };
}

/**
 * Creates a request-scoped Neon serverless Postgres Pool wrapper.
 * In Cloudflare Workers, I/O handles cannot be shared across requests, so
 * callers MUST create one per request and call `db.end()` (typically via
 * `ctx.waitUntil(db.end())`) once the response completes.
 *
 * @param {string} connectionString
 */
export function createDb(connectionString) {
  const pool = new Pool({ connectionString });
  const base = wrapClient(pool);

  return {
    ...base,
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const trx = wrapClient(client);
        const result = await fn(trx);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // Ignore rollback errors if the underlying connection already closed.
        }
        throw err;
      } finally {
        client.release();
      }
    },
    async end() {
      await pool.end();
    },
  };
}
