import { loadCloudConfig, loadDotEnv } from '../config.ts';
import { createPool } from '../cloud/db.ts';
import { reconcileAll } from '../cloud/reconcile.ts';

/**
 * Reconciliation report for the local cloud.
 *
 *   CP_PG_URL=postgresql://… pnpm --filter @controlpark/server cloud:reconcile
 *
 * It explains; it never repairs. Every watermark here is re-derived by walking the stored events
 * and recomputing their hashes, not read back from the table the ingest wrote — so a disagreement
 * between the two shows up as a finding rather than being quietly smoothed over.
 */
loadDotEnv();
const config = loadCloudConfig();
const pool = createPool(config.postgresUrl);

const MARK: Record<string, string> = {
  ok: 'OK      ',
  waiting: 'WAITING ',
  attention: 'ATTENTION',
  alarm: 'ALARM   ',
};

try {
  const report = await reconcileAll(pool);
  console.log('\nControlPark cloud reconciliation\n');

  if (report.devices.length === 0) {
    console.log('  no devices registered — run cloud:register from a site\n');
  }

  for (const device of report.devices) {
    console.log(
      `${MARK[device.severity] ?? device.severity}  device ${device.deviceId.slice(0, 8)}…  lot ${device.lotId.slice(0, 8)}…  ${device.status}`,
    );
    console.log(
      `           ${device.events} events · verified to seq ${device.contiguousSeq} · highest ${device.highestSeq}` +
        (device.quarantined > 0 ? ` · ${device.quarantined} quarantined` : ''),
    );
    for (const finding of device.findings) console.log(`           - ${finding}`);
    console.log('');
  }

  console.log('  totals');
  console.log(`    devices        ${report.totals.devices}`);
  console.log(`    events         ${report.totals.events}`);
  console.log(`    quarantined    ${report.totals.quarantined}`);
  console.log(`    sequence gaps  ${report.totals.gaps}`);
  console.log(`    broken chains  ${report.totals.brokenChains}`);
  console.log(`\n  overall: ${report.severity.toUpperCase()}\n`);

  // A non-zero exit makes this usable as a check in a script or a scheduled job.
  if (report.severity === 'alarm') process.exitCode = 2;
} catch (error) {
  console.error(`\nreconciliation failed: ${(error as Error).message}\n`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
