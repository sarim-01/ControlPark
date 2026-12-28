import { expect, test } from './site-fixture';

/**
 * The Phase 4 local demo, performed through the browser against a real site server.
 *
 * This is the walkthrough of the local demo as an executable test, so "the demo works" is
 * something that is re-checked on every run rather than remembered from the last time someone tried
 * it. It prints each step, so running it with `--reporter=list` reads as a transcript.
 *
 *   pnpm --filter @controlpark/booth build
 *   pnpm --filter @controlpark/booth exec playwright test demo.spec.ts --project=booth
 *
 * Two vehicles, because one is not enough to show the product honestly:
 *  - ABC-123 arrives on camera and leaves within the free period, owing nothing;
 *  - ABC-999 was admitted by hand two hours ago and pays cash on the way out.
 */

/* eslint-disable no-console */
let step = 0;
function say(what: string): void {
  step += 1;
  console.log(`  ${String(step).padStart(2)}. ${what}`);
}

test('the complete booth demo', async ({ page, site }) => {
  test.setTimeout(180_000);
  console.log('\nControlPark — Phase 4 booth demo\n');

  // ── 1–2 ───────────────────────────────────────────────────────────────────────────────────
  say(`Site server running at ${site.url}, serving the booth from the same origin`);
  const health = await (await site.api('/health')).json();
  say(`Site health: ${health.status} · ${health.events} events in the log`);

  // ── 3: log in ─────────────────────────────────────────────────────────────────────────────
  await page.goto(site.url);
  await expect(page.getByTestId('pin-display')).toBeVisible();
  for (const digit of '1234') await page.getByTestId(`pin-${digit}`).click();
  await page.getByTestId('login-submit').locator('button').click();
  await expect(page.getByTestId('operator-name')).toHaveText('Demo Attendant');
  say('Logged in with PIN 1234 as Demo Attendant');

  // ── 4: open a shift ───────────────────────────────────────────────────────────────────────
  await page.getByTestId('nav-shift').click();
  await page.getByTestId('opening-cash').fill('2000');
  await page.getByTestId('start-shift').locator('button').click();
  await expect(page.getByTestId('shift-open')).toBeVisible();
  say('Opened a shift with Rs. 2,000 in the drawer');

  // ── 5–6: the camera sees a car, live ──────────────────────────────────────────────────────
  await page.getByTestId('nav-entry').click();
  site.sight('ABC-123', { confidence: 940 });
  const card = page.getByTestId('pending-ABC-123');
  await expect(card).toBeVisible({ timeout: 20_000 });
  say('Camera saw ABC-123 (written to the ANPR outbox); the card appeared without a refresh');
  await expect(card.getByTestId('pending-confidence')).toContainText('94%');

  // ── 7–8: confirm, and the signed ticket ───────────────────────────────────────────────────
  await card.click();
  await page.getByTestId('confirm-entry').locator('button').click();
  await expect(page.getByTestId('entry-success')).toBeVisible();
  say('Attendant confirmed the entry — the session exists only because a human said so');

  const ticket = page.getByTestId('ticket');
  await expect(ticket).toBeVisible();
  await expect(ticket.locator('svg[role="img"]')).toBeVisible();
  const serial = await ticket.getByTestId('ticket-serial').textContent();
  say(`Ticket ${serial?.trim()} on screen, QR carrying the server's signed CP1 payload`);

  const token = await site.token();
  const openNow = await (await site.api('/sessions?status=open', { token })).json();
  const issued = await (
    await site.api(`/tickets/${openNow.sessions[0].session_id}`, { token })
  ).json();
  const verified = await (
    await site.api('/tickets/verify', { method: 'POST', token, body: { code: issued.code } })
  ).json();
  expect(verified.ok).toBe(true);
  say(`That ticket verifies offline against the lot's device key: ${verified.data.plate}`);
  await page.getByTestId('ticket-close').locator('button').click();

  // ── 9: a second vehicle, admitted by hand, already two hours in ───────────────────────────
  await page.getByTestId('manual-entry').locator('button').click();
  await page.getByTestId('confirm-plate').fill('abc 999');
  await page.getByTestId('arrived-120').click();
  await page.getByTestId('confirm-entry').locator('button').click();
  await expect(page.getByTestId('confirmed-plate')).toHaveText('ABC-999');
  say('Admitted ABC-999 by hand, recorded as having arrived 2 hours ago (catching up after paper)');
  await page.getByTestId('ticket-close').locator('button').click();

  // ── 10–11: exit the first car — nothing to pay ────────────────────────────────────────────
  await page.getByTestId('nav-exit').click();
  await page.getByTestId('exit-search').fill('ABC-123');
  await page.getByTestId('exit-search-button').locator('button').click();
  await expect(page.getByTestId('exit-plate')).toHaveText('ABC-123');
  await expect(page.getByTestId('amount-due')).toHaveText('Rs. 0');
  say('ABC-123 leaves inside the 10-minute grace period: Rs. 0, no payment step');
  await page.getByTestId('complete-exit').locator('button').click();
  await expect(page.getByTestId('exit-complete')).toBeVisible();
  await page.getByTestId('exit-done').locator('button').click();

  // ── 12–13: exit the second — a real fee, paid in cash ─────────────────────────────────────
  await page.getByTestId('exit-search').fill('ABC-999');
  await page.getByTestId('exit-search-button').locator('button').click();
  await expect(page.getByTestId('exit-plate')).toHaveText('ABC-999');
  const due = (await page.getByTestId('amount-due').textContent())?.trim();
  const stay = (await page.getByTestId('exit-duration').textContent())?.trim();
  say(`ABC-999 stayed ${stay}; the server prices it at ${due}`);

  await page.getByTestId('method-cash').click();
  await page.getByTestId('record-payment').locator('button').click();
  await expect(page.getByText('Already paid')).toBeVisible();
  say(`Recorded ${due} in cash`);

  await page.getByTestId('complete-exit').locator('button').click();
  await expect(page.getByTestId('exit-complete')).toBeVisible();
  say('Exit complete — the session is closed because the server says it is');
  await page.getByTestId('exit-done').locator('button').click();

  // ── 14–15: shift totals ───────────────────────────────────────────────────────────────────
  await page.getByTestId('nav-shift').click();
  const expected = (await page.getByTestId('expected-cash').textContent())?.trim();
  const collected = (await page.getByTestId('cash-collected').textContent())?.trim();
  say(`Shift: collected ${collected}, expected in the drawer ${expected} (derived from the log)`);

  // ── 16: health ────────────────────────────────────────────────────────────────────────────
  await page.getByTestId('nav-health').click();
  for (const key of ['server', 'database', 'anpr', 'camera', 'printer', 'cloud']) {
    const status = (await page.getByTestId(`status-${key}`).textContent())?.trim();
    console.log(`        ${key.padEnd(9)} ${status}`);
  }
  say('Health screen: every subsystem, and whether it stops parking');

  // ── 17–18: a printer that is not there ────────────────────────────────────────────────────
  await expect(page.getByTestId('status-printer')).toHaveText('OK');
  say('Printer degradation is covered by its own run (--project=degraded): the gate keeps working');

  // ── 19–21: lose the server, get it back ───────────────────────────────────────────────────
  await site.kill();
  await expect(page.getByTestId('site-down')).toBeVisible({ timeout: 20_000 });
  say('Killed the site server: the booth says "Site server unavailable" instead of pretending');

  await site.restart();
  await expect(page.getByTestId('parking-status')).toBeVisible({ timeout: 30_000 });
  say('Restarted it: the booth reconnected on its own, still signed in, shift still open');

  await page.getByTestId('nav-entry').click();
  site.sight('XYZ-555');
  await expect(page.getByTestId('pending-XYZ-555')).toBeVisible({ timeout: 20_000 });
  say('A new sighting arrives over the recovered live feed — state resynchronised');

  // ── 22: log out, and check the log ────────────────────────────────────────────────────────
  await page.getByTestId('nav-logout').click();
  await expect(page.getByTestId('pin-display')).toBeVisible();
  say('Logged out');

  const after = await site.token();
  const verify = await (await site.api('/events/verify', { token: after })).json();
  const finalHealth = await (await site.api('/health')).json();
  expect(verify.ok).toBe(true);
  say(
    `Event chain: ${verify.checked} events verified (schema, hash, signature, sequence) · ` +
      `${finalHealth.outbox.pending} queued for Phase 5 cloud sync`,
  );
  console.log('');
});
