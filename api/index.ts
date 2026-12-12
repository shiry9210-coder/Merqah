import '../src/db/loadEnv.js';
import express from 'express';
import apiRouter from '../src/server/routes/apiRouter.js';
import { ensureRuntimeSchemaUpgradesOnce } from '../src/db/setupRunner.js';

const app = express();
app.set('trust proxy', 1);

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

app.use(async (_req, _res, next) => {
  await ensureRuntimeSchemaUpgradesOnce();
  next();
});

// Keep JSON/urlencoded parsing scoped so multipart/form-data streams pass straight to multer untouched
app.use(express.json({ limit: '4mb' }));
app.use(express.urlencoded({ extended: true, limit: '4mb' }));

app.use('/api', apiRouter);
app.use('/', apiRouter);

export default app;
