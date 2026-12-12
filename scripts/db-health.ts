import '../src/db/loadEnv.js';
import { checkDatabaseHealth, closeAllPools } from '../src/db/connection.js';

async function main(): Promise<void> {
  try {
    const dbHealth = await checkDatabaseHealth();
    const summary = {
      database: dbHealth,
      geminiApiKeyConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
      objectStorageProvider: 'none',
    };
    console.log(JSON.stringify(summary, null, 2));

    if (!dbHealth.configured) {
      console.log('\nℹ️ متغير DATABASE_URL غير مضبوط حاليًا. أضف رابط اتصال Neon في .env ثم شغّل npm run db:setup.');
      process.exit(0);
    }
    if (!dbHealth.connected) {
      process.exit(1);
    }
  } finally {
    await closeAllPools();
  }
}

main().catch((err) => {
  console.error('❌ فشل فحص صحة قاعدة البيانات:', err instanceof Error ? err.message : err);
  process.exit(1);
});
