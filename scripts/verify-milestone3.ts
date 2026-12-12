import '../src/db/loadEnv.js';
import { closeAllPools, isPostgresConfigured } from '../src/db/connection.js';
import { runMilestone3AcceptanceSuite } from '../src/server/verify/milestone3Suite.js';

async function main() {
  if (!isPostgresConfigured()) {
    console.error('DATABASE_URL is required to run Milestone 3 acceptance verification.');
    process.exit(1);
  }
  const report = await runMilestone3AcceptanceSuite();
  console.log(JSON.stringify(report, null, 2));
  await closeAllPools();
  process.exit(report.ok ? 0 : 1);
}

main().catch(async (err) => {
  console.error('Milestone 3 verification failed:', err);
  await closeAllPools();
  process.exit(1);
});
