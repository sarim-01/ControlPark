import { rmSync } from 'node:fs';
import { loadConfig } from '../config.ts';
import { runScenario } from '../demo/scenario.ts';
import { Site } from '../site.ts';

/**
 * Portable ControlPark demo: the complete parking workflow on a laptop with no printer, no camera,
 * no cloud and no payment provider — but real events, real signatures and real verification.
 *
 *   CP_DEMO=1 pnpm --filter @controlpark/server site:demo [--fresh]
 */
const config = loadConfig({ ...process.env, CP_DEMO: '1' });
if (process.argv.includes('--fresh')) {
  rmSync(config.databasePath, { force: true });
  rmSync(`${config.databasePath}-wal`, { force: true });
  rmSync(`${config.databasePath}-shm`, { force: true });
}
const site = new Site(config);
const requested = process.argv[2];
const plate = requested && !requested.startsWith('--') ? requested : undefined;
const result = await runScenario(site, plate === undefined ? {} : { plate });

console.log(`\nControlPark demo — ${config.lotName} (lot ${config.lotId.slice(0, 8)}…)\n`);
for (const [index, step] of result.steps.entries()) {
  console.log(
    `${String(index + 1).padStart(2)}. ${step.step.padEnd(28)} ${step.detail}  [${step.durationMs} ms]`,
  );
}
console.log('\n--- ticket as printed ---');
console.log(result.ticketPreview);
console.log('\n--- result ---');
console.log(`session   ${result.sessionId}`);
console.log(`plate     ${result.plate}`);
console.log(`stay      ${result.durationMinutes} minutes`);
console.log(`fee       ${result.feePkr} PKR`);
console.log(`events    ${result.events}`);
console.log(`chain     ${result.chainOk ? 'PASS' : 'FAIL'}`);
console.log(`rebuild   ${result.rebuildMatches ? 'identical state' : 'MISMATCH'}`);
console.log(`shift     variance ${result.shiftVariancePkr} PKR`);
await site.close();
