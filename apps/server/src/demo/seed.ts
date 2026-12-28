import { hashPin, type Site } from '../site.ts';
import { demoTariff } from './scenario.ts';
import type { Actor } from '../domain/site-service.ts';

/**
 * The state a booth needs before anyone can sign in: staff with PINs, a published tariff and this
 * device registered so its tickets verify.
 *
 * Deliberately *not* the full scenario. `runScenario` drives a whole parking session and closes the
 * shift; this stops at the point where a human takes over, so the booth demo starts where an
 * attendant's day starts — at the PIN pad, with no shift open.
 *
 * Every write goes through the real domain service, so the demo database is an ordinary event log:
 * verifiable, rebuildable, and indistinguishable in structure from a production one apart from the
 * DEMO identifiers and the stamp on every slip.
 */
export const DEMO_OWNER_ID = '01920000-0000-7000-8000-0000000000e3';
export const DEMO_ATTENDANT_ID = '01920000-0000-7000-8000-0000000000e4';

export interface SeedResult {
  seeded: boolean;
  owner: { staffId: string; pin: string };
  attendant: { staffId: string; pin: string };
  tariff: string;
  events: number;
}

export function seedDemoSite(site: Site, pinSalt: string = site.config.lotId): SeedResult {
  const owner: Actor = { staffId: DEMO_OWNER_ID, role: 'owner' };
  const already = site.service.staff(DEMO_ATTENDANT_ID) !== undefined;

  if (!already) {
    site.service.upsertStaff(owner, {
      staffId: DEMO_OWNER_ID,
      name: 'Demo Owner',
      role: 'owner',
      active: true,
      pinHash: hashPin('9999', pinSalt),
    });
    site.service.upsertStaff(owner, {
      staffId: DEMO_ATTENDANT_ID,
      name: 'Demo Attendant',
      role: 'attendant',
      active: true,
      pinHash: hashPin('1234', pinSalt),
    });
  }

  site.ensureDeviceRegistered('demo-site-server');

  const tariff = demoTariff(site.config.lotName);
  let hasTariff = true;
  try {
    site.service.currentTariff();
  } catch {
    hasTariff = false;
  }
  if (!hasTariff) site.service.publishTariff(owner, tariff, Date.now() - 60_000);

  return {
    seeded: !already,
    owner: { staffId: DEMO_OWNER_ID, pin: '9999' },
    attendant: { staffId: DEMO_ATTENDANT_ID, pin: '1234' },
    tariff: tariff.name,
    events: site.store.count(),
  };
}
