import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';

/**
 * Loads environment variables from `.env.local` (e.g. written by `neon deploy`)
 * and `.env` without overriding variables already injected by the runtime
 * (such as AI Studio Secrets or hosting provider env vars).
 */
export function loadMirqahEnv(): void {
  const root = process.cwd();
  for (const filename of ['.env.local', '.env']) {
    const filePath = path.resolve(root, filename);
    if (fs.existsSync(filePath)) {
      dotenv.config({ path: filePath, override: false, quiet: true });
    }
  }
}

loadMirqahEnv();
