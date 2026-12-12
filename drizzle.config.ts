import './src/db/loadEnv.js';

// Drizzle ORM configuration for Mirqah (مِرقاة) Phase 1 — Neon PostgreSQL 16 + pgvector
// Reads DATABASE_URL strictly from environment variables (never hardcoded).
export default {
  schema: './src/db/schema.ts',
  out: './db/drizzle',
  dialect: 'postgresql' as const,
  dbCredentials: {
    url: process.env.DATABASE_URL ?? '',
  },
};
