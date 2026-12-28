import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../src/api/server.ts';
import { LoginRateLimiter } from '../src/api/rate-limit.ts';
import {
  connectLive,
  createHarness,
  GATE_IN,
  GATE_OUT,
  sighting,
  type Harness,
} from './helpers.ts';

let harness: Harness;
let app: FastifyInstance;
let attendantToken: string;
let ownerToken: string;

beforeEach(async () => {
  harness = await createHarness();
  app = await buildServer(harness.site, { logger: false });
  const attendant = await app.inject({
    method: 'POST',
    url: '/auth/login',
    payload: { pin: '1234' },
  });
  attendantToken = attendant.json().token;
  const owner = await app.inject({ method: 'POST', url: '/auth/login', payload: { pin: '9999' } });
  ownerToken = owner.json().token;
});

afterEach(async () => {
  await app?.close();
  await harness?.close();
});

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

/** Starts listening on a free port; WebSocket tests need a real socket, not `inject`. */
async function listen(): Promise<number> {
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  return typeof address === 'object' && address ? address.port : 0;
}

describe('local API', () => {
  it('serves health without a session and reports components separately', async () => {
    const response = await app.inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.status).toBe('ok');
    expect(body.components.database.status).toBe('ok');
    expect(body.components.printer.status).toBe('ok');
    expect(body.head.seq).toBeGreaterThan(0);
  });

  it('refuses business endpoints without a token', async () => {
    const response = await app.inject({ method: 'GET', url: '/sessions' });
    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('not_authorized');
  });

  it('rejects an unknown PIN', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { pin: '0000' },
    });
    expect(response.statusCode).toBe(403);
  });

  it('runs the entry flow and prints a ticket', async () => {
    const seen = await app.inject({
      method: 'POST',
      url: '/anpr/sighting',
      headers: auth(attendantToken),
      payload: sighting('MNA-1234'),
    });
    expect(seen.statusCode).toBe(201);

    const pending = await app.inject({
      method: 'GET',
      url: '/entry/pending',
      headers: auth(attendantToken),
    });
    expect(pending.json().pending).toHaveLength(1);

    const confirm = await app.inject({
      method: 'POST',
      url: '/entry/confirm',
      headers: auth(attendantToken),
      payload: {
        sightingId: seen.json().sightingId,
        plate: 'MNA-1234',
        vehicleType: 'car',
        gateId: GATE_IN,
      },
    });
    expect(confirm.statusCode).toBe(201);
    const body = confirm.json();
    expect(body.ticket.code.startsWith('CP1.')).toBe(true);
    expect(body.print.output).toBe('preview');
    expect(body.print.preview).toContain('MNA-1234');
    expect(body.print.preview).toContain('DEMO'); // demo lot stamps every slip

    const verify = await app.inject({
      method: 'POST',
      url: '/tickets/verify',
      headers: auth(attendantToken),
      payload: { code: body.ticket.code },
    });
    expect(verify.json().ok).toBe(true);
  });

  it('treats a repeated confirm with the same idempotency key as one entry', async () => {
    const payload = { plate: 'MNA-2222', vehicleType: 'car', gateId: GATE_IN };
    const headers = { ...auth(attendantToken), 'idempotency-key': 'booth-1-confirm-42' };
    const first = await app.inject({ method: 'POST', url: '/entry/confirm', headers, payload });
    const second = await app.inject({ method: 'POST', url: '/entry/confirm', headers, payload });
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(200);
    expect(second.json().replayed).toBe(true);
    expect(second.json().session.session_id).toBe(first.json().session.session_id);
    const sessions = await app.inject({
      method: 'GET',
      url: '/sessions',
      headers: auth(attendantToken),
    });
    expect(sessions.json().sessions).toHaveLength(1);
  });

  it('lets a booth record a vehicle that arrived while the system was down', async () => {
    // ANPR was out for 40 minutes; the attendant is entering the cars that came in on paper. The
    // stay must be billed from when the vehicle arrived, not from when it was typed in.
    const arrived = Date.now() - 90 * 60_000;
    const confirm = await app.inject({
      method: 'POST',
      url: '/entry/confirm',
      headers: auth(attendantToken),
      payload: { plate: 'MNA-7788', vehicleType: 'car', gateId: GATE_IN, entryTs: arrived },
    });
    expect(confirm.statusCode).toBe(201);
    expect(confirm.json().session.entry_ts).toBe(arrived);

    const lookup = await app.inject({
      method: 'GET',
      url: '/exit/lookup?plate=MNA-7788',
      headers: auth(attendantToken),
    });
    // 90 minutes under the test tariff: 50 for the first hour plus one 20 block.
    expect(lookup.json().quote.feePkr).toBe(70);

    // The bound is the domain's, and it holds through the API: no inventing yesterday's arrivals.
    const tooOld = await app.inject({
      method: 'POST',
      url: '/entry/confirm',
      headers: auth(attendantToken),
      payload: {
        plate: 'MNA-7799',
        vehicleType: 'car',
        gateId: GATE_IN,
        entryTs: Date.now() - 48 * 60 * 60_000,
      },
    });
    expect(tooOld.statusCode).toBe(400);
    expect(tooOld.json().error.message).toContain('within the last 24 hours');
  });

  it('validates input and returns structured errors', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/entry/confirm',
      headers: auth(attendantToken),
      payload: { plate: 'MNA-1234', vehicleType: 'spaceship', gateId: GATE_IN },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('invalid_input');
    expect(response.json().requestId).toBeTruthy();
  });

  it('will not let an attendant void, but lets a supervisor', async () => {
    const confirm = await app.inject({
      method: 'POST',
      url: '/entry/confirm',
      headers: auth(attendantToken),
      payload: { plate: 'MNA-3333', vehicleType: 'car', gateId: GATE_IN },
    });
    const sessionId = confirm.json().session.session_id;
    const denied = await app.inject({
      method: 'POST',
      url: `/sessions/${sessionId}/void`,
      headers: auth(attendantToken),
      payload: { reason: 'entered by mistake' },
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.details.requires).toContain('supervisor');

    const allowed = await app.inject({
      method: 'POST',
      url: `/sessions/${sessionId}/void`,
      headers: auth(ownerToken),
      payload: { reason: 'entered by mistake' },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json().session.status).toBe('voided');
  });

  it('runs the exit flow: lookup, payment, close', async () => {
    const confirm = await app.inject({
      method: 'POST',
      url: '/entry/confirm',
      headers: auth(attendantToken),
      payload: { plate: 'MNA-5555', vehicleType: 'car', gateId: GATE_IN },
    });
    const sessionId = confirm.json().session.session_id;

    const lookup = await app.inject({
      method: 'GET',
      url: '/exit/lookup?plate=MNA-5555',
      headers: auth(attendantToken),
    });
    expect(lookup.json().match).toBe('plate');
    const fee = lookup.json().quote.feePkr;

    const paid = await app.inject({
      method: 'POST',
      url: '/payments',
      headers: { ...auth(attendantToken), 'idempotency-key': 'pay-1' },
      payload: { sessionId, amountPkr: Math.max(1, fee), method: 'cash' },
    });
    expect(paid.statusCode).toBe(201);
    const retry = await app.inject({
      method: 'POST',
      url: '/payments',
      headers: { ...auth(attendantToken), 'idempotency-key': 'pay-1' },
      payload: { sessionId, amountPkr: Math.max(1, fee), method: 'cash' },
    });
    expect(retry.json().replayed).toBe(true);
    expect(retry.json().payments).toHaveLength(1);

    const closed = await app.inject({
      method: 'POST',
      url: '/exit/close',
      headers: auth(attendantToken),
      payload: { sessionId, gateId: GATE_OUT, method: 'plate' },
    });
    expect(closed.statusCode).toBe(201);
    expect(closed.json().session.status).toBe('closed');
  });

  it('finds a session by scanning its ticket', async () => {
    const confirm = await app.inject({
      method: 'POST',
      url: '/entry/confirm',
      headers: auth(attendantToken),
      payload: { plate: 'MNA-6666', vehicleType: 'car', gateId: GATE_IN },
    });
    const code = confirm.json().ticket.code;
    const lookup = await app.inject({
      method: 'GET',
      url: `/exit/lookup?ticket=${encodeURIComponent(code)}`,
      headers: auth(attendantToken),
    });
    expect(lookup.json().match).toBe('ticket');
    expect(lookup.json().session.plate).toBe('MNA-6666');
  });

  it('rejects a forged ticket at exit', async () => {
    const lookup = await app.inject({
      method: 'GET',
      url: '/exit/lookup?ticket=CP1.AAAA.BBBB.MNA-0001.C.abc.DDDD.sig',
      headers: auth(attendantToken),
    });
    expect(lookup.statusCode).toBe(422);
    expect(lookup.json().error.code).toBe('ticket_invalid');
  });

  it('exposes the event chain and its verification', async () => {
    const events = await app.inject({
      method: 'GET',
      url: '/events?limit=5',
      headers: auth(attendantToken),
    });
    expect(events.json().events.length).toBeGreaterThan(0);
    const verify = await app.inject({
      method: 'GET',
      url: '/events/verify',
      headers: auth(attendantToken),
    });
    expect(verify.json().ok).toBe(true);
  });

  it('rejects an oversized request body', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/entry/confirm',
      headers: auth(attendantToken),
      payload: {
        plate: 'MNA-1234',
        vehicleType: 'car',
        gateId: GATE_IN,
        junk: 'x'.repeat(300_000),
      },
    });
    expect(response.statusCode).toBe(413);
  });

  it('streams live events to an authenticated booth', async () => {
    const port = await listen();
    const socket = await connectLive(port, attendantToken);
    const messages: string[] = [];
    socket.addEventListener('message', (event) => messages.push(String(event.data)));

    await app.inject({
      method: 'POST',
      url: '/entry/confirm',
      headers: auth(attendantToken),
      payload: { plate: 'MNA-7777', vehicleType: 'car', gateId: GATE_IN },
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    socket.close();

    const parsed = messages.map((message) => JSON.parse(message));
    expect(parsed.some((message) => message.event?.type === 'SessionOpened')).toBe(true);
  });

  it('sends no business events to a socket that never authenticates', async () => {
    const port = await listen();
    const socket = new WebSocket(`ws://127.0.0.1:${port}/live`);
    const messages: string[] = [];
    await new Promise<void>((resolve) => socket.addEventListener('open', () => resolve()));
    socket.addEventListener('message', (event) => messages.push(String(event.data)));

    await app.inject({
      method: 'POST',
      url: '/entry/confirm',
      headers: auth(attendantToken),
      payload: { plate: 'MNA-8811', vehicleType: 'car', gateId: GATE_IN },
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const parsed = messages.map((message) => JSON.parse(message) as { type: string });
    // Only the handshake invitation; a plate never reaches an anonymous listener.
    expect(parsed.map((message) => message.type)).toEqual(['hello']);
    socket.close();
  });

  it('closes a live socket that presents a bad token', async () => {
    const port = await listen();
    const socket = new WebSocket(`ws://127.0.0.1:${port}/live`);
    const closed = new Promise<number>((resolve) =>
      socket.addEventListener('close', (event) => resolve(event.code)),
    );
    await new Promise<void>((resolve) => socket.addEventListener('open', () => resolve()));
    socket.send(JSON.stringify({ type: 'auth', token: 'not-a-real-token' }));
    expect(await closed).toBe(4401);
  });

  it('locks out PIN guessing and forgives a correct PIN', async () => {
    const limiter = new LoginRateLimiter({ attempts: 3, lockoutMs: 60_000 });
    const guarded = await buildServer(harness.site, { logger: false, loginLimiter: limiter });
    const guess = () =>
      guarded.inject({ method: 'POST', url: '/auth/login', payload: { pin: '0000' } });

    expect((await guess()).statusCode).toBe(403);
    expect((await guess()).statusCode).toBe(403);
    expect((await guess()).statusCode).toBe(403);
    const locked = await guess();
    expect(locked.statusCode).toBe(429);
    expect(locked.json().error.code).toBe('rate_limited');
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);

    // The lockout is not per-PIN: the real PIN is refused too while the device is locked out.
    const realPin = await guarded.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { pin: '1234' },
    });
    expect(realPin.statusCode).toBe(429);

    // …but two wrong PINs followed by the right one leave no penalty behind.
    const forgiving = new LoginRateLimiter({ attempts: 3, lockoutMs: 60_000 });
    const second = await buildServer(harness.site, { logger: false, loginLimiter: forgiving });
    await second.inject({ method: 'POST', url: '/auth/login', payload: { pin: '0000' } });
    await second.inject({ method: 'POST', url: '/auth/login', payload: { pin: '0000' } });
    expect(
      (await second.inject({ method: 'POST', url: '/auth/login', payload: { pin: '1234' } }))
        .statusCode,
    ).toBe(200);
    expect(
      (await second.inject({ method: 'POST', url: '/auth/login', payload: { pin: '0000' } }))
        .statusCode,
    ).toBe(403);
    await guarded.close();
    await second.close();
  });

  it('offers close plates instead of guessing which car is at the barrier', async () => {
    for (const plate of ['MNA-1234', 'MNA-1284']) {
      await app.inject({
        method: 'POST',
        url: '/entry/confirm',
        headers: auth(attendantToken),
        payload: { plate, vehicleType: 'car', gateId: GATE_IN },
      });
    }
    const lookup = await app.inject({
      method: 'GET',
      url: '/exit/lookup?plate=MNA-1264',
      headers: auth(attendantToken),
    });
    expect(lookup.statusCode).toBe(200);
    const body = lookup.json();
    expect(body.match).toBe('candidates');
    expect(body.session).toBeNull();
    expect(body.candidates.map((row: { session: { plate: string } }) => row.session.plate)).toEqual(
      expect.arrayContaining(['MNA-1234', 'MNA-1284']),
    );
    // An exact plate still resolves straight to its session.
    const exact = await app.inject({
      method: 'GET',
      url: '/exit/lookup?plate=MNA-1284',
      headers: auth(attendantToken),
    });
    expect(exact.json().match).toBe('plate');
    expect(exact.json().session.plate).toBe('MNA-1284');
  });

  it('tells the booth which gates and vehicle types this lot has', async () => {
    const response = await app.inject({ method: 'GET', url: '/site' });
    const body = response.json();
    expect(body.gates.in).toBeTruthy();
    expect(body.vehicleTypes).toContain('car');
    expect(body.publicKeyHex).toMatch(/^[0-9a-f]{64}$/);
  });

  it('reports every subsystem the booth shows on its health screen', async () => {
    const body = (await app.inject({ method: 'GET', url: '/health' })).json();
    expect(Object.keys(body.components)).toEqual(
      expect.arrayContaining(['server', 'database', 'anpr', 'camera', 'printer', 'cloud']),
    );
    // No camera has reported here, and that is "unknown", not "down".
    expect(body.components.camera.status).toBe('unknown');
    expect(body.components.cloud.status).toBe('offline');
    expect(body.status).toBe('ok'); // cloud being offline is not a parking failure
  });

  it('keeps an attendant signed in across a site server restart', async () => {
    // The commonest real interruption: the box reboots for an update mid-shift. The attendant must
    // not be thrown back to the PIN pad with a queue of cars waiting.
    const before = attendantToken;
    await app.close();
    harness = await harness.restart();
    app = await buildServer(harness.site, { logger: false });

    const sessions = await app.inject({
      method: 'GET',
      url: '/sessions',
      headers: auth(before),
    });
    expect(sessions.statusCode).toBe(200);

    // Logging out still ends it, on the new process too.
    await app.inject({ method: 'POST', url: '/auth/logout', headers: auth(before) });
    const after = await app.inject({ method: 'GET', url: '/sessions', headers: auth(before) });
    expect(after.statusCode).toBe(403);
  });

  it('stores no usable token in the database', async () => {
    const rows = harness.site.db.prepare('SELECT * FROM booth_sessions').all() as {
      token_hash: string;
    }[];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.token_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(row.token_hash).not.toBe(attendantToken);
    }
    // The stored value is the hash of the token, so the file alone grants nothing.
    expect(JSON.stringify(rows)).not.toContain(attendantToken);
  });

  it('refuses a token whose staff member has been deactivated', async () => {
    const staff = harness.site.service.staff(harness.attendant.staffId)!;
    harness.site.service.upsertStaff(harness.owner, {
      staffId: staff.staff_id,
      name: staff.name,
      role: staff.role,
      active: false,
    });
    const response = await app.inject({
      method: 'GET',
      url: '/sessions',
      headers: auth(attendantToken),
    });
    expect(response.statusCode).toBe(403);
  });

  it('never reports the whole site as down because a peripheral died', async () => {
    // The ANPR worker is gone and the printer is unreachable. An attendant can still admit a
    // vehicle by hand and hand over the digital ticket, so the site is degraded, not down.
    harness.site.reportHealth('anpr', 'anpr-outbox', 'down', 'outbox file missing');
    harness.site.reportHealth('printer', 'booth-1', 'down', 'not reachable');
    harness.site.reportHealth('camera', 'entry-1', 'down', 'no frames');
    const body = (await app.inject({ method: 'GET', url: '/health' })).json();
    expect(body.status).toBe('degraded');
    expect(body.components.database.status).toBe('ok');
  });
});
