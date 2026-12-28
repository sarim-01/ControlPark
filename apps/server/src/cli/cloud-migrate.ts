import { loadCloudConfig, loadDotEnv } from '../config.ts';
import { createPool, migrateCloud } from '../cloud/db.ts';

/**
 * Creates or upgrades the local cloud's PostgreSQL schema.
 *
 *   CP_PG_URL=postgresql://… pnpm --filter @controlpark/server cloud:migrate
 *
 * Safe to run repeatedly: each migration runs once, inside a transaction.
 */
loadDotEnv();
const config = loadCloudConfig();
const pool = createPool(config.postgresUrl);

try {
  const result = await migrateCloud(pool);
  const target = new URL(config.postgresUrl);
  // The password is in the connection string and must not reach a terminal or a log.
  console.log(`\ncloud database ${target.pathname.slice(1)} on ${target.host}`);
  console.log(`  schema   ${result.from} → ${result.to}`);
  console.log(
    result.applied.length > 0
      ? `  applied  ${result.applied.join(', ')}\n`
      : '  applied  nothing (already current)\n',
  );
} catch (error) {
  console.error(`\nmigration failed: ${(error as Error).message}\n`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
