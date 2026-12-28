import { expect, openShift, signIn, test } from './site-fixture';

/**
 * A site whose printer is configured but unreachable — the commonest hardware failure in a booth,
 * and the one the whole ticket architecture exists to survive.
 *
 * This project has no thermal printer. What is real here is the failure: the server is configured
 * with a printer address, nothing is listening on it, and the ESC/POS transport genuinely cannot
 * connect. What is *not* proved is that a working printer prints correctly — that needs hardware
 * and is not claimed anywhere.
 *
 * (Configured by the `degraded` Playwright project; see playwright.config.ts.)
 */
test.describe('a booth with a dead printer', () => {
  test('keeps admitting vehicles and hands over the digital ticket', async ({ page, site }) => {
    await signIn(page, site);
    await openShift(page);

    // The site is degraded, not down. That distinction is the difference between an attendant
    // carrying on and an attendant sending cars away.
    await page.getByTestId('nav-health').click();
    await expect(page.getByTestId('status-printer')).toHaveText('DEGRADED');
    await expect(page.getByTestId('health-printer')).toContainText('Does not stop parking');
    await expect(page.getByTestId('status-database')).toHaveText('OK');
    await expect(page.getByTestId('site-down')).toHaveCount(0);

    const notice = page.getByTestId('printer-degraded');
    await expect(notice).toBeVisible();
    await expect(notice).toContainText('Parking operations continue');

    // The gate works.
    await page.getByTestId('nav-entry').click();
    site.sight('MNA-5599');
    const card = page.getByTestId('pending-MNA-5599');
    await expect(card).toBeVisible({ timeout: 20_000 });
    await card.click();
    await page.getByTestId('confirm-entry').locator('button').click();
    await expect(page.getByTestId('entry-success')).toBeVisible();

    // The ticket is a real, signed, scannable ticket — it just did not come out of a machine, and
    // the booth says so rather than letting the driver wait at a silent printer.
    await expect(page.getByTestId('print-fallback')).toContainText('Not printed');
    const ticket = page.getByTestId('ticket');
    await expect(ticket).toBeVisible();
    await expect(ticket.getByTestId('ticket-plate')).toHaveText('MNA-5599');
    await expect(ticket.locator('svg[role="img"]')).toBeVisible();
    await expect(page.getByTestId('print-outcome')).toContainText('Not printed');

    // The same ticket verifies. A digital slip is not a lesser slip.
    const token = await site.token();
    const issued = await (
      await site.api(`/tickets/${await currentSessionId(site, token)}`, { token })
    ).json();
    const verified = await (
      await site.api('/tickets/verify', { method: 'POST', token, body: { code: issued.code } })
    ).json();
    expect(verified.ok).toBe(true);
    expect(verified.data.plate).toBe('MNA-5599');
  });

  test('the whole exit and payment flow is unaffected by the printer', async ({ page, site }) => {
    await signIn(page, site);
    await openShift(page);
    const token = await site.token();
    await site.api('/entry/confirm', {
      method: 'POST',
      token,
      body: {
        plate: 'MNA-6611',
        vehicleType: 'car',
        gateId: '01920000-0000-7000-8000-0000000000e1',
        entryTs: Date.now() - 75 * 60_000, // long enough to owe something
      },
    });

    await page.getByTestId('nav-exit').click();
    await page.getByTestId('exit-search').fill('MNA-6611');
    await page.getByTestId('exit-search-button').locator('button').click();
    await expect(page.getByTestId('amount-due')).toBeVisible();
    await page.getByTestId('record-payment').locator('button').click();
    await expect(page.getByText('Already paid')).toBeVisible();
    await page.getByTestId('complete-exit').locator('button').click();
    await expect(page.getByTestId('exit-complete')).toBeVisible();
  });
});

async function currentSessionId(
  site: { api: (path: string, init?: { token?: string }) => Promise<Response> },
  token: string,
): Promise<string> {
  const sessions = (await (await site.api('/sessions?status=open', { token })).json()) as {
    sessions: { session_id: string }[];
  };
  return sessions.sessions[0]!.session_id;
}
