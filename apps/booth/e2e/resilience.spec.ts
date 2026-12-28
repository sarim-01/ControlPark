import { expect, openShift, signIn, test } from './site-fixture';

const GATE_IN = '01920000-0000-7000-8000-0000000000e1';

/**
 * What happens when things break.
 *
 * These are the tests the phase is really for. A parking booth in a plaza will lose its
 * network, its printer and its power, and the only interesting question is what the attendant sees
 * and whether any money or any vehicle goes missing.
 */
test.describe('resilience', () => {
  test('a dropped live feed reconnects and re-reads state from REST', async ({ page, site }) => {
    await signIn(page, site);
    await openShift(page);
    await page.getByTestId('nav-entry').click();
    await expect(page.getByTestId('live-status')).toContainText('Live');

    // Restart the site box, the way an update or a power blip does. The socket dies with it.
    await site.kill();
    await expect(page.getByTestId('live-status')).toContainText('Reconnecting', {
      timeout: 20_000,
    });

    // Two vehicles arrive while nobody is listening. Their events are written to a log the booth
    // never saw, and nothing will ever replay them to this socket.
    await site.restart();
    const token = await site.token();
    for (const plate of ['MNA-7001', 'MNA-7002']) {
      await site.api('/anpr/sighting', {
        method: 'POST',
        token,
        body: {
          gateId: GATE_IN,
          cameraId: 'offline-cam',
          direction: 'in',
          plate,
          plateRaw: plate.replace('-', ''),
          confidence: 900,
          vehicleType: 'car',
        },
      });
    }

    // That must not matter. Reconnecting triggers a fresh read of the authoritative list, so the
    // booth recovers without needing to know what it missed — or that it missed anything.
    await expect(page.getByTestId('live-status')).toContainText('Live', { timeout: 30_000 });
    await expect(page.getByTestId('pending-MNA-7001')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('pending-MNA-7002')).toBeVisible();

    // And the attendant is still signed in and still on shift: the restart cost them nothing.
    await expect(page.getByTestId('operator-name')).toHaveText('Demo Attendant');
    await expect(page.getByTestId('no-shift')).toHaveCount(0);
  });

  test('the site server going away is stated, not hidden', async ({ page, site }) => {
    await signIn(page, site);
    await openShift(page);
    await page.getByTestId('nav-entry').click();

    await site.kill();

    // The status bar stops claiming the system works. It polls /health, so this is the booth's own
    // observation, not something the (absent) server told it.
    await expect(page.getByTestId('site-down')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('site-down')).toContainText('Site server unavailable');

    // A command attempted now must fail loudly and offer a retry, never pretend to have worked.
    await page.getByTestId('manual-entry').locator('button').click();
    await page.getByTestId('confirm-plate').fill('MNA-6006');
    await page.getByTestId('confirm-entry').locator('button').click();

    const failure = page.getByRole('alert');
    await expect(failure).toContainText('Site server not responding');
    await expect(failure).toContainText('Retrying is safe');
    await expect(page.getByTestId('entry-success')).toHaveCount(0);
  });

  test('a retry after the server comes back admits the vehicle exactly once', async ({
    page,
    site,
  }) => {
    await signIn(page, site);
    await openShift(page);
    await page.getByTestId('nav-entry').click();

    await site.kill();
    await expect(page.getByTestId('site-down')).toBeVisible({ timeout: 20_000 });

    await page.getByTestId('manual-entry').locator('button').click();
    await page.getByTestId('confirm-plate').fill('MNA-6006');
    await page.getByTestId('confirm-entry').locator('button').click();
    await expect(page.getByRole('alert')).toContainText('Site server not responding');

    await site.restart();
    await expect(page.getByTestId('parking-status')).toBeVisible({ timeout: 25_000 });

    // Same attempt, same idempotency key. Press RETRY twice for good measure.
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByTestId('entry-success')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('confirmed-plate')).toHaveText('MNA-6006');

    const token = await site.token();
    const sessions = await (await site.api('/sessions?status=open', { token })).json();
    const matches = sessions.sessions.filter((row: { plate: string }) => row.plate === 'MNA-6006');
    expect(matches).toHaveLength(1); // one vehicle, one session, however many presses
  });

  test('the booth survives a server restart with the session and the shift intact', async ({
    page,
    site,
  }) => {
    await signIn(page, site);
    await openShift(page, 1500);
    const token = await site.token();
    await site.api('/entry/confirm', {
      method: 'POST',
      token,
      body: { plate: 'MNA-8008', vehicleType: 'car', gateId: GATE_IN },
    });

    await site.restart();
    await expect(page.getByTestId('parking-status')).toBeVisible({ timeout: 25_000 });

    // Nothing was in the browser to lose: the shift and the vehicle are in the event log, and the
    // login survives because it is in the database rather than in the old process's memory.
    await page.getByTestId('nav-shift').click();
    await expect(page.getByTestId('shift-open')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId('expected-cash')).toContainText('Rs. 1,500');

    await page.getByTestId('nav-exit').click();
    await page.getByTestId('exit-search').fill('MNA-8008');
    await page.getByTestId('exit-search-button').locator('button').click();
    await expect(page.getByTestId('exit-plate')).toHaveText('MNA-8008');
  });

  test('the internet being down is not the site being down', async ({ page, site }) => {
    await signIn(page, site);
    await openShift(page);

    // There is no cloud in Phase 4 — which is exactly the point. The booth must show the parking
    // system as operational while reporting the cloud as offline, and keep working.
    await expect(page.getByTestId('parking-status')).toContainText('Parking operational');
    await expect(page.getByTestId('cloud-status')).toContainText('Cloud offline');

    await page.getByTestId('nav-entry').click();
    await page.getByTestId('manual-entry').locator('button').click();
    await page.getByTestId('confirm-plate').fill('MNA-4004');
    await page.getByTestId('confirm-entry').locator('button').click();
    await expect(page.getByTestId('entry-success')).toBeVisible();
    await page.getByTestId('ticket-close').locator('button').click();

    // The event is durably queued for a cloud that does not exist yet, and that is not an error.
    await page.getByTestId('nav-health').click();
    await expect(page.getByTestId('status-cloud')).toHaveText('OFFLINE');
    await expect(page.getByTestId('health-cloud')).toContainText('Does not stop parking');
    const pending = await page.getByTestId('outbox-pending').textContent();
    expect(Number(pending)).toBeGreaterThan(0);
  });
});
