import { loadCloudConfig, loadConfig, loadDotEnv } from './config.ts';
import { buildServer } from './api/server.ts';
import { createPool } from './cloud/db.ts';
import { startCloud } from './cloud/server.ts';
import { SyncWorker } from './sync/worker.ts';
import { Site } from './site.ts';

/**
 * One binary, two roles.
 *
 * `MODE=site` is the authoritative edge system for one parking lot: SQLite, the booth, the gates.
 * `MODE=cloud` is the replica that collects evidence from sites it does not control: PostgreSQL,
 * no signing key, no lot of its own.
 *
 * In this phase both run on the same laptop, which is a deployment detail and not an architectural
 * one. Neither process shares state with the other except over HTTP, and the cloud re-verifies
 * everything it is told, so moving it to another machine changes a URL and nothing else.
 */
loadDotEnv();

async function runSite(): Promise<void> {
  const config = loadConfig();
  const site = new Site(config);
  site.ensureDeviceRegistered();
  await site.startAnpr();

  // The sync worker is optional and deliberately non-fatal. A site with no cloud configured is a
  // perfectly good site; a site whose cloud is switched off keeps working and accumulates.
  let sync: SyncWorker | undefined;
  if (config.cloudUrl) {
    sync = new SyncWorker(site.db, {
      cloudUrl: config.cloudUrl,
      deviceId: config.deviceId,
      batchSize: config.syncBatchSize,
      intervalMs: config.syncIntervalMs,
      ...(config.syncToken === undefined ? {} : { token: config.syncToken }),
    });
    site.sync = sync;
    sync.start();
  }

  const app = await buildServer(site);

  const shutdown = async (signal: string): Promise<void> => {
    app.log.info({ signal }, 'shutting down');
    await sync?.stop();
    await app.close();
    await site.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ host: config.host, port: config.port });
  app.log.info(
    {
      lotId: config.lotId,
      deviceId: config.deviceId,
      demo: config.demo,
      db: config.databasePath,
      cloud: config.cloudUrl ?? 'not configured',
    },
    'site server ready',
  );
}

async function runCloud(): Promise<void> {
  const config = loadCloudConfig();
  const pool = createPool(config.postgresUrl);
  const app = await startCloud(config, pool);

  const shutdown = async (signal: string): Promise<void> => {
    app.log.info({ signal }, 'shutting down');
    await app.close();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

const mode = process.env.CP_MODE ?? 'site';
if (mode === 'cloud') await runCloud();
else await runSite();
