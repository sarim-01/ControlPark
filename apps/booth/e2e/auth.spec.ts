import { PIN_ATTENDANT, PIN_OWNER, expect, openShift, signIn, test } from './site-fixture';

/**
 * Signing in, roles, and the rule that matters: the booth may hide a button, but the site server is
 * what refuses the command. These tests check both halves — that the attendant does not see VOID,
 * and that the server says no even when the request is made anyway.
 */
test.describe('authentication', () => {
  test('a valid PIN signs the attendant in; a wrong one says nothing useful', async ({
    page,
    site,
  }) => {
    await page.goto(site.url);
    for (const digit of '0000') await page.getByTestId(`pin-${digit}`).click();
    await page.getByTestId('login-submit').locator('button').click();

    const error = page.getByTestId('login-error');
    await expect(error).toBeVisible();
    // Never "no such operator" vs "wrong PIN": that difference is a list of valid operators.
    await expect(error).toHaveText('PIN not recognised.');
    await expect(page.getByTestId('operator-name')).toHaveCount(0);

    for (const digit of PIN_ATTENDANT) await page.getByTestId(`pin-${digit}`).click();
    await page.getByTestId('login-submit').locator('button').click();
    await expect(page.getByTestId('operator-name')).toHaveText('Demo Attendant');
    await expect(page).toHaveURL(/\/entry$/);
  });

  test('logging out ends the session and blocks the working screens', async ({ page, site }) => {
    await signIn(page, site);
    await page.getByTestId('nav-logout').click();
    await expect(page.getByTestId('pin-display')).toBeVisible();

    // The guard sends a signed-out operator back to the PIN pad.
    await page.goto(`${site.url}/entry`);
    await expect(page.getByTestId('pin-display')).toBeVisible();
    await expect(page.getByTestId('operator-name')).toHaveCount(0);
  });

  test('an attendant is not offered VOID, and the server refuses it regardless', async ({
    page,
    site,
  }) => {
    await signIn(page, site, PIN_ATTENDANT);
    await openShift(page);
    const token = await site.token(PIN_ATTENDANT);
    const created = await (
      await site.api('/entry/confirm', {
        method: 'POST',
        token,
        body: {
          plate: 'MNA-2468',
          vehicleType: 'car',
          gateId: '01920000-0000-7000-8000-0000000000e1',
        },
      })
    ).json();

    await page.getByTestId('nav-exit').click();
    await page.getByTestId('exit-search').fill('MNA-2468');
    await page.getByTestId('exit-search-button').locator('button').click();
    await expect(page.getByTestId('exit-review')).toBeVisible();
    // The interface stays honest: no button for something this operator may not do.
    await expect(page.getByTestId('void-session')).toHaveCount(0);

    // And the button's absence is not the security. Ask the server directly, as an attendant.
    const refused = await site.api(`/sessions/${created.session.session_id}/void`, {
      method: 'POST',
      token,
      body: { reason: 'testing role enforcement from outside the booth' },
    });
    expect(refused.status).toBe(403);
    const body = await refused.json();
    expect(body.error.details.requires).toContain('supervisor');
  });

  test('a supervisor gets the void action and it records a reason', async ({ page, site }) => {
    await signIn(page, site, PIN_OWNER);
    await openShift(page);
    const token = await site.token(PIN_OWNER);
    await site.api('/entry/confirm', {
      method: 'POST',
      token,
      body: {
        plate: 'MNA-1357',
        vehicleType: 'car',
        gateId: '01920000-0000-7000-8000-0000000000e1',
      },
    });

    await page.getByTestId('nav-exit').click();
    await page.getByTestId('exit-search').fill('MNA-1357');
    await page.getByTestId('exit-search-button').locator('button').click();
    await page.getByTestId('void-session').locator('button').click();
    await page.getByTestId('void-reason').fill('driver never entered, barrier test');
    await page.getByTestId('confirm-void').locator('button').click();

    await expect(page.getByTestId('exit-complete')).toBeVisible();
    await expect(page.getByText('Session voided')).toBeVisible();

    // Voiding never deletes: the session is still there, marked, with the reason attached.
    const sessions = await (await site.api('/sessions?status=recent', { token })).json();
    const voided = sessions.sessions.find((row: { plate: string }) => row.plate === 'MNA-1357');
    expect(voided.status).toBe('voided');
    expect(voided.void_reason).toBe('driver never entered, barrier test');
  });

  test('repeated wrong PINs lock the pad, and the booth says for how long', async ({
    page,
    site,
  }) => {
    await page.goto(site.url);
    // The server allows five before it starts charging for guesses.
    for (let attempt = 0; attempt < 6; attempt++) {
      for (const digit of '0000') await page.getByTestId(`pin-${digit}`).click();
      await page.getByTestId('login-submit').locator('button').click();
      await expect(page.getByTestId('login-error')).toBeVisible();
    }
    await expect(page.getByTestId('login-error')).toContainText('Too many failed attempts');
    await expect(page.getByTestId('login-error')).toContainText('seconds');

    // While locked out, even the correct PIN is refused — the lockout is on the device.
    for (const digit of PIN_ATTENDANT) await page.getByTestId(`pin-${digit}`).click();
    await page.getByTestId('login-submit').locator('button').click();
    await expect(page.getByTestId('login-error')).toContainText('Too many failed attempts');
    await expect(page.getByTestId('operator-name')).toHaveCount(0);
  });

  test('the browser never receives a signing key', async ({ page, site }) => {
    await signIn(page, site);
    await openShift(page);
    const token = await site.token();
    const confirmed = await (
      await site.api('/entry/confirm', {
        method: 'POST',
        token,
        body: {
          plate: 'MNA-5150',
          vehicleType: 'car',
          gateId: '01920000-0000-7000-8000-0000000000e1',
        },
      })
    ).json();

    // The booth holds a ticket it can display and a token it can spend — and nothing it could sign
    // with. Every stored value is checked, not just the ones we expect to be there.
    const stored = await page.evaluate(() => ({
      session: Object.fromEntries(
        Object.entries(sessionStorage).map(([key, value]) => [key, String(value)]),
      ),
      local: Object.fromEntries(
        Object.entries(localStorage).map(([key, value]) => [key, String(value)]),
      ),
    }));
    const everything = JSON.stringify(stored);
    expect(everything).not.toMatch(/secretKey|privateKey|secret_key/i);
    // A 64-hex-character string is what an Ed25519 secret key looks like on the wire.
    expect(everything).not.toMatch(/[0-9a-f]{64}/);
    expect(everything).not.toContain('pin');

    // The site's *public* key is fine to serve — it is what verifies a ticket offline.
    const siteInfo = await (await site.api('/site')).json();
    expect(siteInfo.publicKeyHex).toMatch(/^[0-9a-f]{64}$/);
    expect(siteInfo).not.toHaveProperty('secretKeyHex');
    expect(confirmed.ticket.code.startsWith('CP1.')).toBe(true);
  });
});
