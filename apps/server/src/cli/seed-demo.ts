import { rmSync } from 'node:fs';
import { loadConfig } from '../config.ts';
import { seedDemoSite } from '../demo/seed.ts';
import { Site } from '../site.ts';

/**
 * Prepares a demo site for the booth: two staff PINs, a tariff and this device's key registered.
 *
 *   CP_DEMO=1 pnpm --filter @controlpark/server site:seed-demo [--fresh]
 *
 * Then start the server and the booth and sign in. Nothing is faked — the booth talks to this
 * database through the same API a plaza would use.
 */
const config = loadConfig({ ...process.env, CP_DEMO: '1' });
if (process.argv.includes('--fresh')) {
  for (const suffix of ['', '-wal', '-shm']) {
    rmSync(`${config.databasePath}${suffix}`, { force: true });
  }
}

const site = new Site(config);
const result = seedDemoSite(site);

console.log(`\nControlPark demo site — ${config.lotName}`);
console.log(`  database   ${config.databasePath}`);
console.log(`  lot        ${config.lotId}`);
console.log(`  gates      in=${config.gateInId ?? '(unset)'} out=${config.gateOutId ?? '(unset)'}`);
console.log(`  tariff     ${result.tariff}`);
console.log(`  events     ${result.events}`);
console.log(`  staff      PIN 1234 = Demo Attendant · PIN 9999 = Demo Owner (supervisor rights)`);
console.log(result.seeded ? '\nseeded.\n' : '\nalready seeded — nothing changed.\n');
await site.close();
