import '../src/db/loadEnv.js';
import express from 'express';
import apiRouter from '../src/server/routes/apiRouter.js';
import { checkDatabaseHealth, isPostgresConfigured } from '../src/db/connection.js';
import { ensureAuthLookupFunction } from '../src/db/setupRunner.js';

const app = express();
app.set('trust proxy', 1);

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

app.use(express.json({ limit: '4mb' }));
app.use(express.urlencoded({ extended: true, limit: '4mb' }));

let initPromise: Promise<void> | null = null;
function ensureInitializedOnce(): Promise<void> {
  if (!initPromise) {
    initPromise = (async () => {
      if (!isPostgresConfigured()) return;
      const health = await checkDatabaseHealth();
      if (health.connected) {
        await ensureAuthLookupFunction();
      }
    })().catch((err) => {
      console.error('Mirqah Vercel init warning:', err instanceof Error ? err.message : err);
      initPromise = null;
    });
  }
  return initPromise;
}

app.use(async (_req, _res, next) => {
  await ensureInitializedOnce();
  next();
});

app.use('/api', apiRouter);
app.use('/', apiRouter);

export default app;
