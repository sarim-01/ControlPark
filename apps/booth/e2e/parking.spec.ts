import { expect, openShift, signIn, test } from './site-fixture';

/**
 * The journey the whole product exists for, driven through the browser against a real site server:
 *
 *   camera sees a plate → card appears live → attendant confirms → signed ticket →
 *   exit lookup → server-priced fee → cash payment → session closed
 *
 * Nothing here is stubbed. The sighting is a line in the ANPR outbox, the ticket QR carries the
 * server's Ed25519 signature, and the fee is whatever the tariff engine says.
 */
test.describe('the parking journey', () => {
  test('a vehicle arrives, is admitted, pays and leaves', async ({ page, site }) => {
    await signIn(page, site);
    await openShift(page, 2000);

    // ── the camera sees a car ────────────────────────────────────────────────────────────────
    await page.getByTestId('nav-entry').click();
    site.sight('MNA-1234', { confidence: 940 });

    // No refresh, no polling loop in the test: the card arrives over the live feed.
    const card = page.getByTestId('pending-MNA-1234');
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(card.getByTestId('pending-confidence')).toContainText('94%');

    // ── the attendant admits it ──────────────────────────────────────────────────────────────
    await card.click();
    await expect(page.getByTestId('ai-read')).toHaveText('MNA-1234');
    await page.getByTestId('confirm-entry').locator('button').click();

    await expect(page.getByTestId('entry-success')).toBeVisible();
    await expect(page.getByTestId('confirmed-plate')).toHaveText('MNA-1234');

    // ── the ticket ───────────────────────────────────────────────────────────────────────────
    const ticket = page.getByTestId('ticket');
    await expect(ticket).toBeVisible(); // shown automatically after a confirmation
    await expect(ticket.getByTestId('ticket-plate')).toHaveText('MNA-1234');
    // The QR is drawn from the server's signed payload, so there is a real QR on screen.
    await expect(ticket.locator('svg[role="img"]')).toBeVisible();
    await expect(page.getByText('*** DEMO ***')).toBeVisible(); // a demo slip says so
    await page.getByTestId('ticket-close').locator('button').click();

    // The pending card is gone: the server no longer lists it, and the booth re-read the list.
    await expect(page.getByTestId('pending-MNA-1234')).toHaveCount(0);

    // ── the car leaves ───────────────────────────────────────────────────────────────────────
    await page.getByTestId('nav-exit').click();
    await page.getByTestId('exit-search').fill('MNA-1234');
    await page.getByTestId('exit-search-button').locator('button').click();

    await expect(page.getByTestId('exit-review')).toBeVisible();
    await expect(page.getByTestId('exit-plate')).toHaveText('MNA-1234');

    // The amount is the server's. This car came in seconds ago and the tariff gives ten minutes of
    // grace, so it owes nothing — and the booth goes straight to letting it out rather than asking
    // for a payment method it does not need. (money.spec.ts drives the paying path, at Rs. 70.)
    await expect(page.getByTestId('amount-due')).toHaveText('Rs. 0');
    await expect(page.getByText('Already paid')).toBeVisible();
    await expect(page.getByTestId('record-payment')).toHaveCount(0);

    await page.getByTestId('complete-exit').locator('button').click();
    await expect(page.getByTestId('exit-complete')).toBeVisible();

    // ── and the log agrees ───────────────────────────────────────────────────────────────────
    const token = await site.token();
    const sessions = await (await site.api('/sessions?status=recent', { token })).json();
    expect(sessions.sessions[0].plate).toBe('MNA-1234');
    expect(sessions.sessions[0].status).toBe('closed');
    expect(sessions.sessions[0].fee_pkr).toBe(0);

    const verify = await (await site.api('/events/verify', { token })).json();
    expect(verify.ok).toBe(true); // the chain the booth just wrote still verifies
  });

  test('an attendant corrects a misread plate and the correction is recorded', async ({
    page,
    site,
  }) => {
    await signIn(page, site);
    await openShift(page);
    await page.getByTestId('nav-entry').click();

    // The camera reads a 2 where there is an 8 — the classic OCR confusion.
    site.sight('MNA-1284', { confidence: 620, raw: 'MNA1284' });
    const card = page.getByTestId('pending-MNA-1284');
    await expect(card).toBeVisible({ timeout: 15_000 });
    // Low confidence is shown in the colour that means "look at the actual plate".
    await expect(card.getByTestId('pending-confidence')).toContainText('62%');
    await card.click();

    await page.getByTestId('confirm-plate').fill('MNA-1234');
    await expect(page.getByTestId('correction-notice')).toBeVisible();
    await page.getByTestId('confirm-entry').locator('button').click();

    await expect(page.getByTestId('confirmed-plate')).toHaveText('MNA-1234');

    // The correction is an event of its own, not an overwrite: it is labelled training data.
    const token = await site.token();
    const events = await (await site.api('/events?limit=200', { token })).json();
    const corrections = events.events.filter(
      (event: { type: string }) => event.type === 'PlateCorrected',
    );
    expect(corrections).toHaveLength(1);
    expect(corrections[0].payload.fromPlate).toBe('MNA-1284');
    expect(corrections[0].payload.toPlate).toBe('MNA-1234');

    // And the session records that a human, not the camera, decided the plate.
    const sessions = await (await site.api('/sessions?status=open', { token })).json();
    expect(sessions.sessions[0].plate).toBe('MNA-1234');
    expect(sessions.sessions[0].plate_source).toBe('corrected');
  });

  test('manual entry works with no camera involved at all', async ({ page, site }) => {
    await signIn(page, site);
    await openShift(page);
    await page.getByTestId('nav-entry').click();

    await page.getByTestId('manual-entry').locator('button').click();
    await expect(page.getByTestId('confirm-panel')).toBeVisible();
    // Typed the way an attendant types it, not the way the system stores it.
    await page.getByTestId('confirm-plate').fill('leb 7777');
    await page.getByTestId('confirm-entry').locator('button').click();

    // The shared Pakistani plate parser normalised it, on both sides of the wire.
    await expect(page.getByTestId('confirmed-plate')).toHaveText('LEB-7777');

    const token = await site.token();
    const sessions = await (await site.api('/sessions?status=open', { token })).json();
    expect(sessions.sessions[0].plate).toBe('LEB-7777');
    // Flagged as manual, so it stands out in the owner's leakage report.
    expect(sessions.sessions[0].plate_source).toBe('manual');
  });

  test('a second vehicle on the same plate is refused, with the reason', async ({ page, site }) => {
    await signIn(page, site);
    await openShift(page);
    const token = await site.token();
    await site.api('/entry/confirm', {
      method: 'POST',
      token,
      body: {
        plate: 'MNA-9090',
        vehicleType: 'car',
        gateId: '01920000-0000-7000-8000-0000000000e1',
      },
    });

    await page.getByTestId('nav-entry').click();
    await page.getByTestId('manual-entry').locator('button').click();
    await page.getByTestId('confirm-plate').fill('MNA-9090');
    await page.getByTestId('confirm-entry').locator('button').click();

    // Not a stack trace and not a silent failure: the plate is in, here is when, go to Exit.
    const warning = page.getByTestId('already-parked');
    await expect(warning).toBeVisible();
    await expect(warning).toContainText('already parked');
    await expect(warning).toContainText('Close the open session at Exit');
  });

  test('exit by scanned ticket finds the same session as the plate would', async ({
    page,
    site,
  }) => {
    await signIn(page, site);
    await openShift(page);
    const token = await site.token();
    const confirmed = await (
      await site.api('/entry/confirm', {
        method: 'POST',
        token,
        body: {
          plate: 'MNA-4321',
          vehicleType: 'car',
          gateId: '01920000-0000-7000-8000-0000000000e1',
        },
      })
    ).json();

    await page.getByTestId('nav-exit').click();
    // A USB 2D scanner types the QR payload into the focused field and presses Enter.
    await page.getByTestId('exit-search').fill(confirmed.ticket.code);
    await page.getByTestId('exit-search-button').locator('button').click();

    await expect(page.getByTestId('exit-plate')).toHaveText('MNA-4321');
    await expect(page.getByText('Matched by scanned ticket')).toBeVisible();
  });

  test('two close plates are offered, never guessed between', async ({ page, site }) => {
    await signIn(page, site);
    await openShift(page);
    const token = await site.token();
    for (const plate of ['MNA-1234', 'MNA-1284']) {
      await site.api('/entry/confirm', {
        method: 'POST',
        token,
        body: { plate, vehicleType: 'car', gateId: '01920000-0000-7000-8000-0000000000e1' },
      });
    }

    await page.getByTestId('nav-exit').click();
    await page.getByTestId('exit-search').fill('MNA-1264');
    await page.getByTestId('exit-search-button').locator('button').click();

    const candidates = page.getByTestId('exit-candidates');
    await expect(candidates).toBeVisible();
    await expect(candidates).toContainText('Pick the vehicle at the barrier');
    await expect(page.getByTestId('candidate-MNA-1234')).toBeVisible();
    await expect(page.getByTestId('candidate-MNA-1284')).toBeVisible();
    // Nothing is charged until the attendant picks one.
    await expect(page.getByTestId('amount-due')).toHaveCount(0);

    await page.getByTestId('candidate-MNA-1284').click();
    await expect(page.getByTestId('exit-plate')).toHaveText('MNA-1284');
  });

  test('a plate with no open session says so and offers the open list', async ({ page, site }) => {
    await signIn(page, site);
    await openShift(page);

    await page.getByTestId('nav-exit').click();
    await page.getByTestId('exit-search').fill('ZZZ-9999');
    await page.getByTestId('exit-search-button').locator('button').click();

    await expect(page.getByTestId('exit-not-found')).toBeVisible();
    await page.getByTestId('browse-open').locator('button').click();
    await expect(page.getByTestId('open-sessions')).toBeVisible();
  });
});
