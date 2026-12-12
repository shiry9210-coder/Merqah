import './src/db/loadEnv.js';
import path from 'node:path';
import express from 'express';
import { createServer as createViteServer } from 'vite';
import apiRouter from './src/server/routes/apiRouter.js';
import { processNextAvailableJobs } from './src/server/worker/ingestionWorker.js';
import { checkDatabaseHealth, isPostgresConfigured } from './src/db/connection.js';
import { ensureAuthLookupFunction, runDatabaseSetup } from './src/db/setupRunner.js';

async function initializeNeonDatabaseIfNeeded(): Promise<void> {
  if (!isPostgresConfigured()) return;

  try {
    const preHealth = await checkDatabaseHealth();
    if (preHealth.connected && (preHealth.tablesMissing.length > 0 || preHealth.rolesMissing.length > 0)) {
      console.log('Mirqah: initializing Neon PostgreSQL schema, roles, and seed data...');
      const setupResult = await runDatabaseSetup();
      console.log('Mirqah: Neon setup complete -> ok:', setupResult.ok);
    } else if (preHealth.connected) {
      await ensureAuthLookupFunction();
    }
  } catch (err) {
    console.error('Mirqah: Neon initialization error:', err instanceof Error ? err.message : err);
  }
}

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;

  app.set('trust proxy', 1);

  // Baseline security headers
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  app.use(express.json({ limit: '4mb' }));
  app.use(express.urlencoded({ extended: true, limit: '4mb' }));

  // Mount Mirqah Phase 1 API routes
  app.use('/api', apiRouter);

  // Periodic lightweight background queue sweep (resumes delayed retries / recovered leases)
  const workerInterval = setInterval(() => {
    void processNextAvailableJobs(2);
  }, 15_000);
  workerInterval.unref();

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Mirqah full-stack server listening on http://0.0.0.0:${PORT}`);
    void initializeNeonDatabaseIfNeeded();
  });
}

startServer().catch((err) => {
  console.error('Failed to start Mirqah server:', err);
  process.exit(1);
});
