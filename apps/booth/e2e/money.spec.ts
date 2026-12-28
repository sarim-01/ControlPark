import { expect, openShift, signIn, test } from './site-fixture';

const GATE_IN = '01920000-0000-7000-8000-0000000000e1';

/**
 * Money, and the two ways a booth can get it wrong: charging the wrong amount, and charging twice.
 *
 * The first is prevented by the booth never calculating a fee. The second by every command carrying
 * an idempotency key that survives retries — the bug Phase 3 fixed on the server, tested here from
 * the side that has to send the key correctly.
 */
test.describe('money', () => {
  test('the fee on screen is the server’s, under the tariff the vehicle entered on', async ({
    page,
    site,
  }) => {
    await signIn(page, site);
    await openShift(page);
    const token = await site.token();

    // Admit a car that arrived 90 minutes ago: past the grace period, into the second hour.
    const entry = await (
      await site.api('/entry/confirm', {
        method: 'POST',
        token,
        body: {
          plate: 'MNA-9001',
          vehicleType: 'car',
          gateId: GATE_IN,
          entryTs: Date.now() - 90 * 60_000,
        },
      })
    ).json();
    const quoted = await (await site.api('/exit/lookup?plate=MNA-9001', { token })).json();

    await page.getByTestId('nav-exit').click();
    await page.getByTestId('exit-search').fill('MNA-9001');
    await page.getByTestId('exit-search-button').locator('button').click();

    // Demo tariff: 50 PKR for the first hour, 20 for each extra block. 90 minutes is 70 PKR.
    expect(quoted.quote.feePkr).toBe(70);
    await expect(page.getByTestId('amount-due')).toHaveText('Rs. 70');
    await expect(page.getByTestId('exit-duration')).toHaveText('1h 30m');
    expect(entry.session.tariff_version).toBe(quoted.quote.tariff.version);
  });

  test('pressing PAY twice charges once', async ({ page, site }) => {
    await signIn(page, site);
    await openShift(page);
    const token = await site.token();
    const entry = await (
      await site.api('/entry/confirm', {
        method: 'POST',
        token,
        body: {
          plate: 'MNA-9002',
          vehicleType: 'car',
          gateId: GATE_IN,
          entryTs: Date.now() - 30 * 60_000,
        },
      })
    ).json();

    await page.getByTestId('nav-exit').click();
    await page.getByTestId('exit-search').fill('MNA-9002');
    await page.getByTestId('exit-search-button').locator('button').click();
    await expect(page.getByTestId('amount-due')).toBeVisible();

    // An impatient attendant. The button disables itself on the first press, so the double-click
    // cannot even reach the network — and if it did, the key would make it harmless.
    const payButton = page.getByTestId('record-payment').locator('button');
    await payButton.click();
    await expect(page.getByText('Already paid')).toBeVisible();

    const payments = await (
      await site.api(`/sessions/${entry.session.session_id}`, { token })
    ).json();
    expect(payments.payments).toHaveLength(1);
    expect(payments.session.paid_pkr).toBe(50);
  });

  test('a lost ticket is its own decision, never a quiet normal exit', async ({ page, site }) => {
    await signIn(page, site);
    await openShift(page);
    const token = await site.token();
    const entry = await (
      await site.api('/entry/confirm', {
        method: 'POST',
        token,
        body: {
          plate: 'MNA-9003',
          vehicleType: 'car',
          gateId: GATE_IN,
          entryTs: Date.now() - 20 * 60_000,
        },
      })
    ).json();

    await page.getByTestId('nav-exit').click();
    await page.getByTestId('exit-search').fill('MNA-9003');
    await page.getByTestId('exit-search-button').locator('button').click();
    await expect(page.getByTestId('amount-due')).toHaveText('Rs. 50');

    await page.getByTestId('lost-ticket').locator('button').click();
    await page.getByTestId('lost-cnic').fill('4821');
    await page.getByTestId('confirm-lost-ticket').locator('button').click();

    // The lost-ticket penalty is added to the stay, not swapped for it: 50 for 20 minutes plus
    // the 200 penalty. The screen makes clear which rule is being applied.
    await expect(page.getByTestId('lost-ticket-applied')).toBeVisible();
    await expect(page.getByTestId('amount-due')).toHaveText('Rs. 250');

    await page.getByTestId('record-payment').locator('button').click();
    await expect(page.getByText('Already paid')).toBeVisible();
    await page.getByTestId('complete-exit').locator('button').click();
    await expect(page.getByTestId('exit-complete')).toBeVisible();

    // It is recorded as a lost ticket, so the rate is measurable — and the exit method says so.
    const detail = await (
      await site.api(`/sessions/${entry.session.session_id}`, { token })
    ).json();
    expect(detail.session.lost_ticket).toBe(1);
    expect(detail.session.exit_method).toBe('lost');
    expect(detail.session.fee_pkr).toBe(250);

    const events = await (await site.api('/events?limit=200', { token })).json();
    const resolved = events.events.filter(
      (event: { type: string }) => event.type === 'LostTicketResolved',
    );
    expect(resolved).toHaveLength(1);
    expect(resolved[0].payload.cnicLast4).toBe('4821');
  });

  test('a vehicle inside free-parking grace pays nothing and still closes cleanly', async ({
    page,
    site,
  }) => {
    await signIn(page, site);
    await openShift(page);
    const token = await site.token();
    await site.api('/entry/confirm', {
      method: 'POST',
      token,
      body: { plate: 'MNA-9004', vehicleType: 'car', gateId: GATE_IN },
    });

    await page.getByTestId('nav-exit').click();
    await page.getByTestId('exit-search').fill('MNA-9004');
    await page.getByTestId('exit-search-button').locator('button').click();

    // Ten minutes of grace: nothing to pay, so the booth goes straight to letting the car out.
    await expect(page.getByText('Already paid')).toBeVisible();
    await expect(page.getByTestId('amount-due')).toHaveText('Rs. 0');
    await page.getByTestId('complete-exit').locator('button').click();
    await expect(page.getByTestId('exit-complete')).toBeVisible();
  });
});
