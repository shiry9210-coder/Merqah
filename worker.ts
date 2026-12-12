import './src/db/loadEnv.js';
import os from 'node:os';
import { closeAllPools, isPostgresConfigured } from './src/db/connection.js';
import { ensureRuntimeSchemaUpgradesOnce } from './src/db/setupRunner.js';
import { activeStore as mirqahStore } from './src/server/store/store.js';
import { claimAndProcessOneJob } from './src/server/worker/ingestionWorker.js';

const WORKER_ID =
  process.env.WORKER_ID?.trim() || `mirqah-worker-${os.hostname()}-${process.pid}`;
const POLL_INTERVAL_MS = Math.max(
  500,
  Number.parseInt(process.env.WORKER_POLL_INTERVAL_MS ?? '2000', 10) || 2000
);
const LEASE_SECONDS = Math.max(
  60,
  Number.parseInt(process.env.WORKER_LEASE_SECONDS ?? '240', 10) || 240
);
const MAX_EMBEDS_PER_JOB = Math.max(
  1,
  Number.parseInt(process.env.WORKER_MAX_EMBEDS_PER_JOB ?? '200', 10) || 200
);
const RUN_ONCE = process.argv.includes('--once');

let shuttingDown = false;
let sleepTimer: ReturnType<typeof setTimeout> | null = null;
let wakeSleep: (() => void) | null = null;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    wakeSleep = resolve;
    sleepTimer = setTimeout(() => {
      sleepTimer = null;
      wakeSleep = null;
      resolve();
    }, ms);
  });
}

function requestShutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[worker:${WORKER_ID}] received ${signal}; draining current job before exit...`);
  if (sleepTimer) {
    clearTimeout(sleepTimer);
    sleepTimer = null;
  }
  if (wakeSleep) {
    wakeSleep();
    wakeSleep = null;
  }
}

process.on('SIGINT', () => requestShutdown('SIGINT'));
process.on('SIGTERM', () => requestShutdown('SIGTERM'));

async function main(): Promise<void> {
  if (isPostgresConfigured()) {
    await ensureRuntimeSchemaUpgradesOnce();
  }

  const engineInfo = mirqahStore.getEngineInfo();
  console.log(
    `[worker:${WORKER_ID}] started | mode=${RUN_ONCE ? 'once' : 'continuous'} | engine=${engineInfo.databaseEngine} | geminiConfigured=${engineInfo.geminiConfigured} | pollMs=${POLL_INTERVAL_MS} | leaseSec=${LEASE_SECONDS}`
  );

  let processedCount = 0;

  while (!shuttingDown) {
    try {
      const result = await claimAndProcessOneJob({
        workerId: WORKER_ID,
        leaseSeconds: LEASE_SECONDS,
        maxEmbedsPerJob: MAX_EMBEDS_PER_JOB,
        onLog: (line) => console.log(line),
      });

      if (result) {
        processedCount += 1;
        // Immediately check for the next ready job without sleeping when queue is non-empty
        continue;
      }

      if (RUN_ONCE) {
        break;
      }
    } catch (err) {
      console.error(
        `[worker:${WORKER_ID}] poll/claim error:`,
        err instanceof Error ? err.message : err
      );
      if (RUN_ONCE) {
        process.exitCode = 1;
        break;
      }
    }

    if (!shuttingDown) {
      await sleep(POLL_INTERVAL_MS);
    }
  }

  console.log(`[worker:${WORKER_ID}] stopped cleanly | totalProcessed=${processedCount}`);
  await closeAllPools().catch(() => {});
}

main().catch(async (err) => {
  console.error(`[worker:${WORKER_ID}] fatal error:`, err);
  await closeAllPools().catch(() => {});
  process.exit(1);
});
