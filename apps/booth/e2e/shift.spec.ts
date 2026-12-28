import { expect, signIn, test } from './site-fixture';

const GATE_IN = '01920000-0000-7000-8000-0000000000e1';

/**
 * Shift accounting through the booth.
 *
 * The number under test is the *variance*: expected cash comes from the event log, counted cash is
 * the operator's declaration, and the booth may not blur the two. A shift screen that let an
 * attendant adjust "expected" would turn the owner's only cash control into a formality.
 */
test.describe('shift', () => {
  test('entry is refused until a shift is open, and says why', async ({ page, site }) => {
    await signIn(page, site);
    await page.getByTestId('nav-entry').click();

    const blocked = page.getByTestId('no-shift');
    await expect(blocked).toBeVisible();
    await expect(blocked).toContainText('No active shift');
    await expect(blocked).toContainText('Open a shift before admitting vehicles');

    // The screen offers the way out rather than leaving the operator to find it.
    await page.getByTestId('no-shift').getByRole('button').click();
    await expect(page.getByTestId('shift-closed')).toBeVisible();
  });

  test('open a shift, take money, close it and see the variance', async ({ page, site }) => {
    await signIn(page, site);

    await page.getByTestId('nav-shift').click();
    await page.getByTestId('opening-cash').fill('2000');
    await page.getByTestId('start-shift').locator('button').click();
    await expect(page.getByTestId('shift-open')).toBeVisible();
    await expect(page.getByTestId('expected-cash')).toContainText('Rs. 2,000');

    // One car in, paid in cash, out again — through the API, because this test is about the money.
    const token = await site.token();
    const entry = await (
      await site.api('/entry/confirm', {
        method: 'POST',
        token,
        body: { plate: 'MNA-3030', vehicleType: 'car', gateId: GATE_IN },
      })
    ).json();
    const quote = await (await site.api('/exit/lookup?plate=MNA-3030', { token })).json();
    await site.api('/payments', {
      method: 'POST',
      token,
      body: {
        sessionId: entry.session.session_id,
        amountPkr: quote.quote.feePkr,
        method: 'cash',
      },
    });

    await page.reload();
    await expect(page.getByTestId('shift-open')).toBeVisible();
    const expected = 2000 + quote.quote.feePkr;
    await expect(page.getByTestId('expected-cash')).toContainText(
      `Rs. ${expected.toLocaleString('en-PK')}`,
    );
    await expect(page.getByTestId('cash-collected')).toContainText(
      `Rs. ${quote.quote.feePkr.toLocaleString('en-PK')}`,
    );
    await expect(page.getByTestId('vehicles-inside')).toHaveText('1');

    // The drawer is 50 short. The booth must show that before the operator commits to it.
    await page.getByTestId('counted-cash').fill(String(expected - 50));
    const preview = page.getByTestId('variance-preview');
    await expect(preview).toBeVisible();
    await expect(preview).toContainText('-Rs. 50');

    await page.getByTestId('close-shift').locator('button').click();
    const summary = page.getByTestId('shift-summary');
    await expect(summary).toBeVisible();
    await expect(summary).toContainText('-Rs. 50');
    await expect(summary).toContainText('Drawer is short');

    // And the server agrees — the figures on screen are the ones in the log.
    const closed = await (await site.api('/events?limit=200', { token })).json();
    const shiftClosed = closed.events.filter(
      (event: { type: string }) => event.type === 'ShiftClosed',
    );
    expect(shiftClosed).toHaveLength(1);
    expect(shiftClosed[0].payload.expectedCashPkr).toBe(expected);
    expect(shiftClosed[0].payload.countedCashPkr).toBe(expected - 50);
    expect(shiftClosed[0].payload.variancePkr).toBe(-50);
  });

  test('a balanced drawer is stated plainly, not celebrated', async ({ page, site }) => {
    await signIn(page, site);
    await page.getByTestId('nav-shift').click();
    await page.getByTestId('opening-cash').fill('500');
    await page.getByTestId('start-shift').locator('button').click();
    await expect(page.getByTestId('shift-open')).toBeVisible();

    await page.getByTestId('counted-cash').fill('500');
    await expect(page.getByTestId('variance-preview')).toContainText('Rs. 0');
    await page.getByTestId('close-shift').locator('button').click();
    await expect(page.getByTestId('shift-summary')).toContainText('Drawer balances');
  });
});
