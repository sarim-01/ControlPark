import { loadConfig } from '../config.ts';
import { projectionSnapshot, rebuildProjections } from '../projections/index.ts';
import { Site } from '../site.ts';

/**
 * Rebuilds every read model from the event log:
 *   pnpm --filter @controlpark/server site:rebuild-projections
 * Refuses to run on a broken chain — rebuilding from events you cannot trust would launder them.
 */
const site = new Site(loadConfig());
const integrity = site.verifyEvents();
if (!integrity.ok) {
  console.error(
    'FAIL  event chain is broken; run site:verify-events first. Projections untouched.',
  );
  await site.close();
  process.exit(1);
}
const before = JSON.stringify(projectionSnapshot(site.db)).length;
const events = site.store.list({ limit: Number.MAX_SAFE_INTEGER });
const result = rebuildProjections(site.db, events);
const after = projectionSnapshot(site.db);
console.log(
  `rebuilt ${result.events} events in ${result.durationMs} ms (last seq ${result.lastSeq})`,
);
for (const [table, rows] of Object.entries(after))
  console.log(`  ${table.padEnd(18)} ${rows.length}`);
console.log(`snapshot size before=${before} after=${JSON.stringify(after).length}`);
await site.close();
