// Node HTTP adapter around the Hono Worker app (`server/worker.js`) for
// Vitest + Supertest contract tests against a local Postgres container.
// Production runs `server/worker.js` directly on Cloudflare Workers with
// `@neondatabase/serverless`.
import pg from 'pg';
import { createApp } from './worker.js';

pg.types.setTypeParser(1700, parseFloat);

function wrapPgClient(client) {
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

const pools = new Map();

function getPool(connectionString) {
  let pool = pools.get(connectionString);
  if (!pool) {
    pool = new pg.Pool({ connectionString, max: 10, allowExitOnIdle: true });
    pool.on('error', () => {
      // Ignore idle client errors when the ephemeral test DB tears down.
    });
    pools.set(connectionString, pool);
  }
  return pool;
}

function createNodePgDb(connectionString) {
  const pool = getPool(connectionString);
  const base = wrapPgClient(pool);

  return {
    ...base,
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const trx = wrapPgClient(client);
        const result = await fn(trx);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // Ignore rollback errors if connection already closed.
        }
        throw err;
      } finally {
        client.release();
      }
    },
    async end() {
      // Pool is shared across requests in the Node test adapter.
    },
  };
}

const honoApp = createApp({ dbFactory: createNodePgDb });

// Standard Node `http.RequestListener` compatible with `supertest(app)`.
async function app(req, res) {
  try {
    const origin = `http://${req.headers.host || 'localhost'}`;
    const url = new URL(req.url || '/', origin);

    const chunks = [];
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      for await (const chunk of req) {
        chunks.push(chunk);
      }
    }
    const body = chunks.length ? Buffer.concat(chunks) : undefined;

    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const v of value) headers.append(key, v);
      } else {
        headers.set(key, value);
      }
    }

    const request = new Request(url.toString(), {
      method: req.method,
      headers,
      body,
    });

    const response = await honoApp.fetch(request, {
      DATABASE_URL: process.env.DATABASE_URL,
      APP_TZ: process.env.APP_TZ || 'America/Caracas',
    });

    res.statusCode = response.status;
    response.headers.forEach((value, key) => {
      res.setHeader(key, value);
    });

    if (response.body) {
      const buf = Buffer.from(await response.arrayBuffer());
      res.end(buf);
    } else {
      res.end();
    }
  } catch (err) {
    res.statusCode = 500;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ error: { code: 'internal_error', message: err.message } }));
  }
}

export default app;
