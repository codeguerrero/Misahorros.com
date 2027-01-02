// `/api` router: mounts every resource router plus /health and /bootstrap.
import { Hono } from 'hono';
import { requireActiveProfile } from '../services/profiles.js';
import { buildBootstrapPayload } from '../services/bootstrap.js';
import settingsRouter from './settings.js';
import profilesRouter from './profiles.js';
import categoriesRouter from './categories.js';
import monthsRouter from './months.js';
import transactionsRouter from './transactions.js';
import fundsRouter from './funds.js';
import importRouter from './import.js';

const router = new Hono();

router.get('/health', async (c) => {
  const db = c.get('db');
  await db.query('SELECT 1');
  return c.json({ status: 'ok', db: 'ok' });
});

router.get('/bootstrap', async (c) => {
  const db = c.get('db');
  return c.json(await buildBootstrapPayload(db, { monthKey: c.req.query('month') }));
});

router.route('/settings', settingsRouter);
router.route('/profiles', profilesRouter);

// Profile-scoped routers: single enforcement point at the mount point.
// In Hono, `/*` matches both the mount root (e.g. `/transactions`) and any
// nested path (e.g. `/transactions/:id`).
router.use('/categories/*', requireActiveProfile);
router.route('/categories', categoriesRouter);

router.use('/months/*', requireActiveProfile);
router.route('/months', monthsRouter);

router.use('/transactions/*', requireActiveProfile);
router.route('/transactions', transactionsRouter);

router.use('/funds/*', requireActiveProfile);
router.route('/funds', fundsRouter);

router.use('/import/*', requireActiveProfile);
router.route('/import', importRouter);

export default router;
