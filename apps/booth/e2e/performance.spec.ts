import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, openShift, signIn, test } from './site-fixture';

const GATE_IN = '01920000-0000-7000-8000-0000000000e1';
const REPORT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../reports/phase4-performance.json',
);

interface Timing {
  operation: string;
  n: number;
  p50: number;
  p95: number;
  max: number;
}

const timings: Timing[] = [];

function record(operation: string, samples: number[]): Timing {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q: number) =>
    Number(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!.toFixed(1));
  const timing: Timing = {
    operation,
    n: sorted.length,
    p50: at(0.5),
    p95: at(0.95),
    max: Number(sorted[sorted.length - 1]!.toFixed(1)),
  };
  timings.push(timing);
  return timing;
}

/**
 * What the attendant actually waits for.
 *
 * Measured in a real Chromium against a real site server writing to real SQLite with
 * synchronous=FULL — not a synthetic benchmark. The numbers land in `reports/phase4-performance.json`
 * and in the phase report, with the machine they were taken on, because a measurement without its
 * conditions is not a measurement.
 *
 * The bar is not "fast for a web app". It is that a vehicle at a barrier never waits for software.
 */
test.describe.configure({ mode: 'serial' });

test.describe('booth performance', () => {
  test.afterAll(() => {
    if (timings.length === 0) return;
    mkdirSync(dirname(REPORT), { recursive: true });
    writeFileSync(
      REPORT,
      `${JSON.stringify(
        {
          measuredAt: new Date().toISOString(),
          platform: `${process.platform} node ${process.versions.node}`,
          browser: 'chromium (Playwright)',
          conditions:
            'booth served by the site server over loopback; SQLite WAL + synchronous=FULL; no printer',
          timings,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
  });

  test('cold load, navigation, and the operator-facing commands', async ({ page, site }) => {
    // ── initial load: kiosk start, or a reload after a crash ────────────────────────────────
    const loads: number[] = [];
    for (let run = 0; run < 5; run++) {
      const started = Date.now();
      await page.goto(site.url, { waitUntil: 'load' });
      await expect(page.getByTestId('pin-display')).toBeVisible();
      loads.push(Date.now() - started);
    }
    const load = record('initial app load (to interactive PIN pad)', loads);
    expect(load.p95).toBeLessThan(3_000);

    await signIn(page, site);
    await openShift(page, 2000);

    // ── route transitions: lazy-loaded screens ──────────────────────────────────────────────
    const routes: number[] = [];
    for (let run = 0; run < 8; run++) {
      const target = run % 2 === 0 ? 'nav-exit' : 'nav-entry';
      const marker = run % 2 === 0 ? 'exit-search' : 'pending-list';
      const started = Date.now();
      await page.getByTestId(target).click();
      await expect(page.getByTestId(marker)).toBeVisible();
      routes.push(Date.now() - started);
    }
    const route = record('route transition', routes);
    expect(route.p95).toBeLessThan(1_000);

    // ── a vehicle appearing: ANPR outbox → server → WebSocket → rendered card ────────────────
    await page.getByTestId('nav-entry').click();
    const sightings: number[] = [];
    for (let run = 0; run < 8; run++) {
      const plate = `MNA-${5100 + run}`;
      const started = Date.now();
      site.sight(plate);
      await expect(page.getByTestId(`pending-${plate}`)).toBeVisible({ timeout: 15_000 });
      sightings.push(Date.now() - started);
    }
    // The ANPR outbox is polled every 500 ms, so this is dominated by the poll, not by the booth.
    // It is the number that matters operationally, which is why it is measured end to end.
    record('camera sighting to visible card (500 ms outbox poll included)', sightings);

    // ── confirm entry: the press an attendant makes hundreds of times a day ──────────────────
    const confirms: number[] = [];
    for (let run = 0; run < 8; run++) {
      const plate = `MNA-${5100 + run}`;
      await page.getByTestId(`pending-${plate}`).click();
      const started = Date.now();
      await page.getByTestId('confirm-entry').locator('button').click();
      await expect(page.getByTestId('entry-success')).toBeVisible();
      confirms.push(Date.now() - started);
      await page.getByTestId('ticket-close').locator('button').click();
      await page.getByTestId('new-entry').locator('button').click();
    }
    const confirm = record('CONFIRM ENTRY press to ticket on screen', confirms);
    // Two different budgets, and they must not be confused. The 300 ms in the plan is the *server's*
    // budget to persist the event and start printing, measured in Phase 3 at p95 15.5 ms. This
    // number is the whole browser round trip — click, HTTP, signing, projection, response, and
    // rendering a dialog with a freshly encoded QR. The gate that applies to it is the master
    // plan's "entry ≤ 3 s of attendant time", inside which this has to leave room for a human to
    // look at the plate and press the button.
    expect(confirm.p95).toBeLessThan(1_000);

    // ── exit search ─────────────────────────────────────────────────────────────────────────
    await page.getByTestId('nav-exit').click();
    const searches: number[] = [];
    for (let run = 0; run < 8; run++) {
      const plate = `MNA-${5100 + run}`;
      await page.getByTestId('exit-search').fill(plate);
      const started = Date.now();
      await page.getByTestId('exit-search-button').locator('button').click();
      await expect(page.getByTestId('exit-plate')).toHaveText(plate);
      searches.push(Date.now() - started);
      await page.getByTestId('exit-cancel').locator('button').click();
    }
    const search = record('exit search to session on screen', searches);
    expect(search.p95).toBeLessThan(1_000);

    // ── payment: a car that owes money, so the payment path is really exercised ──────────────
    const token = await site.token();
    const payments: number[] = [];
    for (let run = 0; run < 8; run++) {
      const plate = `MNA-${6200 + run}`;
      await site.api('/entry/confirm', {
        method: 'POST',
        token,
        body: {
          plate,
          vehicleType: 'car',
          gateId: GATE_IN,
          entryTs: Date.now() - 80 * 60_000,
        },
      });
      await page.getByTestId('exit-search').fill(plate);
      await page.getByTestId('exit-search-button').locator('button').click();
      await expect(page.getByTestId('amount-due')).toBeVisible();

      const started = Date.now();
      await page.getByTestId('record-payment').locator('button').click();
      await expect(page.getByText('Already paid')).toBeVisible();
      payments.push(Date.now() - started);

      await page.getByTestId('complete-exit').locator('button').click();
      await expect(page.getByTestId('exit-complete')).toBeVisible();
      await page.getByTestId('exit-done').locator('button').click();
    }
    const payment = record('RECORD PAYMENT press to confirmed', payments);
    expect(payment.p95).toBeLessThan(1_000);

    // ── live update while the operator is looking at another screen ──────────────────────────
    await page.getByTestId('nav-entry').click();
    const live: number[] = [];
    for (let run = 0; run < 10; run++) {
      const plate = `MNA-${7300 + run}`;
      const started = Date.now();
      await site.api('/anpr/sighting', {
        method: 'POST',
        token,
        body: {
          gateId: GATE_IN,
          cameraId: 'perf-cam',
          direction: 'in',
          plate,
          plateRaw: plate.replace('-', ''),
          confidence: 900,
          vehicleType: 'car',
        },
      });
      await expect(page.getByTestId(`pending-${plate}`)).toBeVisible({ timeout: 10_000 });
      live.push(Date.now() - started);
    }
    const propagation = record('WebSocket event to rendered card', live);
    expect(propagation.p95).toBeLessThan(1_000);
  });
});
