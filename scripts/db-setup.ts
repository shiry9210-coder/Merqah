import '../src/db/loadEnv.js';
import { closeAllPools } from '../src/db/connection.js';
import { runDatabaseSetup } from '../src/db/setupRunner.js';

async function main(): Promise<void> {
  try {
    const result = await runDatabaseSetup();
    for (const s of result.steps) {
      const icon = s.status === 'ok' ? '✅' : s.status === 'skipped' ? '⏭️' : '❌';
      console.log(`${icon} [${s.step}] ${s.detail}`);
    }
    if (result.health) {
      console.log('\nDatabase Health:', JSON.stringify(result.health, null, 2));
    }
    if (!result.ok) {
      console.error('❌ فشل تنفيذ db:setup:', result.error);
      process.exit(1);
    }
    console.log('\n✅ اكتملت تهيئة قاعدة بيانات مِرقاة على PostgreSQL بنجاح.');
  } finally {
    await closeAllPools();
  }
}

main().catch((err) => {
  console.error('❌ خطأ غير متوقع في db:setup:', err instanceof Error ? err.message : err);
  process.exit(1);
});
