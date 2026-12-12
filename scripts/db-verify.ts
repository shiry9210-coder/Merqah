import '../src/db/loadEnv.js';
import { closeAllPools } from '../src/db/connection.js';
import { runDatabaseVerify } from '../src/db/setupRunner.js';

async function main(): Promise<void> {
  try {
    const result = await runDatabaseVerify();
    if (result.error) {
      console.error('❌', result.error);
      process.exit(1);
    }
    for (const t of result.tests) {
      console.log(`${t.passed ? '✅ PASS' : '❌ FAIL'}: ${t.title}`);
      for (const n of t.notices) {
        console.log(`   ↳ NOTICE: ${n}`);
      }
      if (t.error) {
        console.log(`   ↳ ERROR: ${t.error}`);
      }
    }
    console.log(`\nSummary: ${result.passedCount}/${result.totalCount} PostgreSQL verification tests passed.`);
    if (!result.ok) process.exit(1);
  } finally {
    await closeAllPools();
  }
}

main().catch((err) => {
  console.error('❌ فشل تشغيل db:verify:', err instanceof Error ? err.message : err);
  process.exit(1);
});
