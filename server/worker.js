// Cloudflare Workers entrypoint: Hono app serving `/api/*` with a
// request-scoped Neon serverless Postgres Pool and centralized error
// handling matching the shared `{ error: { code, message, field? } }`
// contract. Static PWA assets are served by Cloudflare Workers Static Assets.
import { Hono } from 'hono';
import { createDb } from './db.js';
import { internalError } from './errors.js';
import apiRouter from './routes/index.js';

/**
 * Factory allowing tests to pass a custom `createDb` implementation (e.g. a
 * local `pg` Pool in contract tests) while production uses Neon serverless.
 */
export function createApp({ dbFactory = createDb } = {}) {
  const app = new Hono();

  app.use('/api/*', async (c, next) => {
    const databaseUrl = c.env?.DATABASE_URL;
    if (!databaseUrl) {
      throw internalError('DATABASE_URL secret is not configured');
    }

    const db = dbFactory(databaseUrl);
    c.set('db', db);
    c.set('appTz', c.env?.APP_TZ || 'America/Caracas');

    try {
      await next();
    } finally {
      let executionCtx = null;
      try {
        executionCtx = c.executionCtx;
      } catch {
        // Direct app.fetch() in Node tests may omit ExecutionContext.
      }
      if (executionCtx?.waitUntil) {
        executionCtx.waitUntil(db.end());
      } else {
        await db.end();
      }
    }
  });

  app.route('/api', apiRouter);

  app.notFound((c) => {
    if (c.req.path.startsWith('/api/')) {
      return c.json(
        {
          error: {
            code: 'not_found',
            message: `No such endpoint: ${c.req.method} ${c.req.path}`,
          },
        },
        404
      );
    }
    return c.text('Not Found', 404);
  });

  app.onError((err, c) => {
    if (err.status) {
      const body = { error: { code: err.code, message: err.message } };
      if (err.field) body.error.field = err.field;
      return c.json(body, err.status);
    }

    // Postgres SQLSTATE: check_violation, foreign_key_violation, unique_violation.
    if (err.code === '23514' || err.code === '23503' || err.code === '23505') {
      return c.json(
        {
          error: { code: 'bad_request', message: err.detail || err.message },
        },
        400
      );
    }

    console.error(err);
    return c.json(
      {
        error: { code: 'internal_error', message: 'Internal server error' },
      },
      500
    );
  });

  return app;
}

const app = createApp();
export default app;
