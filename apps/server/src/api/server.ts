import { join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  plateDistance,
  type ControlParkEvent,
  type StaffRole,
  type Tariff,
} from '@controlpark/shared';
import { DomainError } from '../domain/errors.ts';
import { buildTicketDocument } from '../tickets/output.ts';
import type { SessionRow } from '../domain/types.ts';
import { LoginRateLimiter } from './rate-limit.ts';
import type { Session, Site } from '../site.ts';

const PlateSightedInput = z.object({
  gateId: z.uuid(),
  cameraId: z.string().min(1).max(64),
  direction: z.enum(['in', 'out']),
  plate: z.string().max(32).nullable(),
  plateRaw: z.string().max(32),
  confidence: z.int().min(0).max(1000),
  vehicleType: z.enum(['car', 'motorcycle', 'rickshaw', 'van', 'heavy']).nullable(),
  imageRef: z.string().max(200).optional(),
});

const ConfirmEntryInput = z.object({
  sightingId: z.uuid().optional(),
  plate: z.string().min(2).max(32),
  vehicleType: z.enum(['car', 'motorcycle', 'rickshaw', 'van', 'heavy']),
  gateId: z.uuid(),
  /**
   * When the vehicle actually arrived, for a booth catching up: ANPR was down for half an hour and
   * the attendant is now entering the cars that came in on paper. Without it those stays are billed
   * from the moment someone got round to typing them, and the lot simply loses that money.
   *
   * The domain bounds it (never in the future, never more than 24 hours back) and it becomes the
   * event's own timestamp, so a back-dated entry is as auditable as any other.
   */
  entryTs: z.int().positive().optional(),
  print: z.boolean().default(true),
});

const PaymentInput = z.object({
  sessionId: z.uuid(),
  amountPkr: z.int().min(1).max(10_000_000),
  method: z.enum(['cash', 'raast', 'exempt']),
  reference: z.string().max(64).optional(),
});

const CloseInput = z.object({
  sessionId: z.uuid(),
  gateId: z.uuid(),
  method: z.enum(['ticket', 'plate', 'lost']).default('plate'),
  sightingId: z.uuid().optional(),
});

/** Roles allowed to perform each guarded operation; checked on the server, never in the booth. */
const REQUIRED_ROLE: Record<string, StaffRole[]> = {
  void: ['supervisor', 'owner', 'admin'],
  tariff: ['supervisor', 'owner', 'admin'],
  staff: ['owner', 'admin'],
  devices: ['owner', 'admin'],
};

export interface ApiOptions {
  /** Disables request logging in tests. */
  logger?: boolean | object;
  /** Overrides the login limiter, so a test does not have to wait out a real lockout. */
  loginLimiter?: LoginRateLimiter;
}

export async function buildServer(site: Site, options: ApiOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger ?? { level: site.config.logLevel },
    bodyLimit: site.config.maxBodyBytes,
    genReqId: () => crypto.randomUUID(),
  });
  await app.register(websocket);
  const loginLimiter = options.loginLimiter ?? new LoginRateLimiter();

  const clients = new Set<{ send(data: string): void }>();
  site.store.onAppend((event) => broadcast(event));

  function broadcast(event: ControlParkEvent): void {
    const message = JSON.stringify({
      type: 'event',
      event: {
        id: event.id,
        type: event.type,
        seq: event.seq,
        ts: event.ts,
        payload: event.payload,
      },
    });
    for (const client of clients) {
      try {
        client.send(message);
      } catch {
        clients.delete(client);
      }
    }
  }

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof DomainError) {
      request.log.info({ code: error.code, details: error.details }, 'domain rejection');
      return reply.status(error.status).send({
        error: { code: error.code, message: error.message, details: error.details ?? null },
        requestId: request.id,
      });
    }
    if (error instanceof z.ZodError) {
      return reply.status(400).send({
        error: {
          code: 'invalid_input',
          message: 'request failed validation',
          details: error.issues,
        },
        requestId: request.id,
      });
    }
    request.log.error({ err: error }, 'unhandled error');
    const failure = error as { statusCode?: number; message?: string };
    const status = failure.statusCode && failure.statusCode >= 400 ? failure.statusCode : 500;
    // Never leak internals to the booth; the detail is in the server log under this request id.
    return reply.status(status).send({
      error: {
        code: status === 500 ? 'internal' : 'request_failed',
        message: status === 500 ? 'internal error' : (failure.message ?? 'request failed'),
      },
      requestId: request.id,
    });
  });

  function requireSession(request: FastifyRequest): Session {
    const header = request.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
    const session = site.authenticate(token);
    if (!session) throw new DomainError('not_authorized', 'sign in with a booth PIN');
    return session;
  }

  function requireRole(session: Session, action: keyof typeof REQUIRED_ROLE): void {
    const allowed = REQUIRED_ROLE[action] ?? [];
    if (!allowed.includes(session.role)) {
      throw new DomainError('not_authorized', `${session.role} may not ${action}`, {
        requires: allowed,
      });
    }
  }

  const idempotencyKey = (request: FastifyRequest): string | undefined => {
    const key = request.headers['idempotency-key'];
    return typeof key === 'string' && key.length > 0 ? key.slice(0, 128) : undefined;
  };

  // ---- health and site ------------------------------------------------------------------------

  app.get('/health', async () => {
    const reported = site.service.health();
    const anpr = site.anpr.status();
    const printer = await site.ticketOutput.status();
    // The booth's health screen asks about named subsystems, so name them here rather than making a
    // client guess which rows of `reported` matter. Camera health only exists if something reported
    // it — "unknown" is the truth on a site with no camera wired up, and is not an error.
    const camera = pickReported(reported, 'camera') ?? {
      status: 'unknown' as const,
      detail: 'no camera has reported to this site',
    };
    const outbox = site.service.outboxStatus();
    const components = {
      server: { status: 'ok' as const, detail: `up ${Math.round(process.uptime())} s` },
      database: { status: 'ok' as const, detail: site.config.databasePath },
      anpr,
      camera,
      printer,
      // Cloud sync. "offline" is a status, not a failure: a site with no cloud configured, or one
      // whose cloud is switched off, must keep working exactly as well. The booth shows this line
      // as "does not stop parking" for precisely that reason.
      cloud: cloudHealth(site, outbox),
      reported,
    };
    // A dead printer, a dead camera or a dead ANPR worker *degrade* this site; none of them stops
    // the gate, because an attendant can still admit a vehicle by hand and hand over the digital
    // ticket. Only the server and its database are fatal, and if either were gone this response
    // would not exist. So nothing reachable here can report "down" for the site as a whole —
    // saying otherwise would train an operator to ignore the one word that should stop them.
    const worst = [anpr.status, printer.status, ...reported.map((row) => row.status)].some(
      (status) => status === 'down' || status === 'degraded',
    )
      ? 'degraded'
      : 'ok';
    return {
      status: worst,
      mode: site.config.mode,
      demo: site.config.demo,
      lotId: site.config.lotId,
      deviceId: site.config.deviceId,
      events: site.store.count(),
      head: site.store.head(),
      outbox,
      components,
      uptimeSeconds: Math.round(process.uptime()),
    };
  });

  app.get('/site', async () => {
    const tariff = safeTariff(site);
    return {
      lotId: site.config.lotId,
      orgId: site.config.orgId,
      deviceId: site.config.deviceId,
      lotName: site.config.lotName,
      demo: site.config.demo,
      publicKeyHex: site.service.identity.publicKeyHex,
      // Gates come from site configuration; a client may not invent one.
      gates: {
        in: site.config.gateInId ?? null,
        out: site.config.gateOutId ?? null,
      },
      // The vehicle types this lot actually prices — the booth's dropdown, straight from the tariff.
      vehicleTypes: tariff ? Object.keys(tariff.rules) : [],
      tariff,
    };
  });

  app.post('/auth/login', async (request, reply) => {
    const body = z.object({ pin: z.string().min(4).max(32) }).parse(request.body);
    // One booth device per site server, so the client address is the right bucket: it stops a PIN
    // walk from any one machine without letting a wrong PIN at gate 1 lock out gate 2.
    const bucket = request.ip || 'unknown';
    const before = loginLimiter.check(bucket);
    if (!before.allowed) {
      request.log.warn({ bucket, retryAfter: before.retryAfterSeconds }, 'login locked out');
      return reply
        .status(429)
        .header('retry-after', String(before.retryAfterSeconds))
        .send({
          error: {
            code: 'rate_limited',
            message: `too many failed PINs — wait ${before.retryAfterSeconds} s`,
            details: { retryAfterSeconds: before.retryAfterSeconds },
          },
          requestId: request.id,
        });
    }
    let session;
    try {
      session = site.login(body.pin);
    } catch (error) {
      const after = loginLimiter.fail(bucket);
      request.log.warn({ bucket, remaining: after.remaining }, 'login rejected');
      throw error;
    }
    loginLimiter.succeed(bucket);
    return {
      token: session.token,
      staffId: session.staffId,
      name: session.name,
      role: session.role,
      shiftId: session.shiftId ?? null,
      expiresAt: session.expiresAt,
    };
  });

  app.post('/auth/logout', async (request) => {
    const session = requireSession(request);
    site.logout(session.token);
    return { ok: true };
  });

  // ---- ANPR evidence --------------------------------------------------------------------------

  app.post('/anpr/sighting', async (request, reply) => {
    requireSession(request);
    const payload = PlateSightedInput.parse(request.body);
    const key = idempotencyKey(request);
    const result = site.service.recordSighting(payload, key);
    return reply.status(result.replayed ? 200 : 201).send({
      sightingId: result.event.id,
      replayed: result.replayed,
      seq: result.event.seq,
    });
  });

  app.get('/entry/pending', async (request) => {
    requireSession(request);
    const query = z
      .object({
        direction: z.enum(['in', 'out']).default('in'),
        limit: z.coerce.number().int().min(1).max(200).default(50),
      })
      .parse(request.query);
    return { pending: site.service.pendingEntries(query.direction, query.limit) };
  });

  app.post('/entry/:sightingId/dismiss', async (request) => {
    requireSession(request);
    const params = z.object({ sightingId: z.uuid() }).parse(request.params);
    site.service.dismissPending(params.sightingId);
    return { ok: true };
  });

  // ---- entry ----------------------------------------------------------------------------------

  app.post('/entry/confirm', async (request, reply) => {
    const session = requireSession(request);
    const body = ConfirmEntryInput.parse(request.body);
    const key = idempotencyKey(request);
    const result = site.service.confirmEntry(site.actor(session), {
      ...(body.sightingId === undefined ? {} : { sightingId: body.sightingId }),
      plate: body.plate,
      vehicleType: body.vehicleType,
      gateId: body.gateId,
      ...(body.entryTs === undefined ? {} : { entryTs: body.entryTs }),
      ...(key === undefined ? {} : { idempotencyKey: key }),
    });
    const ticket = site.service.ticketFor(result.session.session_id);
    let print: unknown = null;
    if (body.print) {
      const document = buildTicketDocument({
        lotName: site.config.lotName,
        lotId: site.config.lotId,
        sessionId: result.session.session_id,
        plate: result.session.plate,
        vehicleType: result.session.vehicle_type,
        entryTs: result.session.entry_ts,
        qr: ticket.code,
        demo: site.config.demo,
        staffName: session.name,
      });
      const printed = await site.ticketOutput.print(document);
      print = {
        output: printed.output,
        durationMs: Math.round(printed.durationMs),
        preview: printed.preview ?? null,
      };
    }
    request.log.info(
      {
        sessionId: result.session.session_id,
        plate: result.session.plate,
        replayed: result.replayed,
      },
      'entry confirmed',
    );
    return reply.status(result.replayed ? 200 : 201).send({
      session: result.session,
      ticket: { code: ticket.code, serial: ticket.serial },
      print,
      replayed: result.replayed,
    });
  });

  // ---- sessions and exit ----------------------------------------------------------------------

  app.get('/sessions', async (request) => {
    requireSession(request);
    const query = z
      .object({
        status: z.enum(['open', 'recent']).default('open'),
        limit: z.coerce.number().int().min(1).max(200).default(50),
      })
      .parse(request.query);
    return {
      sessions:
        query.status === 'open'
          ? site.service.openSessions(query.limit)
          : site.service.recentSessions(query.limit),
    };
  });

  app.get('/sessions/:sessionId', async (request) => {
    requireSession(request);
    const params = z.object({ sessionId: z.uuid() }).parse(request.params);
    const session = site.service.requireSession(params.sessionId);
    return { session, payments: site.service.paymentsForSession(params.sessionId) };
  });

  app.get('/exit/lookup', async (request) => {
    requireSession(request);
    const query = z
      .object({ plate: z.string().max(32).optional(), ticket: z.string().max(400).optional() })
      .parse(request.query);
    if (query.ticket) {
      const check = site.service.verifyTicketCode(query.ticket);
      if (!check.ok) {
        throw new DomainError('ticket_invalid', `ticket rejected: ${check.reason}`, {
          reason: check.reason,
        });
      }
      const found = check.session;
      if (!found)
        throw new DomainError('not_found', 'ticket is valid but its session is not on this device');
      return { match: 'ticket', session: found, quote: quoteOrNull(site, found.session_id) };
    }
    if (!query.plate) throw new DomainError('invalid_input', 'give a plate or a ticket');
    const normalized = query.plate.toUpperCase().replace(/\s+/g, '');
    const exact = site.service.openSessionForPlate(normalized);
    if (exact) {
      return {
        match: 'plate',
        session: exact,
        quote: quoteOrNull(site, exact.session_id),
        candidates: [],
      };
    }
    // No exact match. The camera and the attendant both misread plates, so offer what is close —
    // but never pick for them: "MNA-1234" and "MNA-1284" are one keystroke apart and one of them
    // is about to be charged. The attendant decides which car is in front of them.
    const candidates = nearOpenSessions(site, normalized);
    if (candidates.length > 0) {
      return {
        match: 'candidates',
        session: null,
        quote: null,
        candidates: candidates.map((row) => ({
          session: row.session,
          distance: row.distance,
          quote: quoteOrNull(site, row.session.session_id),
        })),
      };
    }
    throw new DomainError('not_found', `no open session for ${query.plate}`, {
      plate: normalized,
    });
  });

  app.post('/payments', async (request, reply) => {
    const session = requireSession(request);
    const body = PaymentInput.parse(request.body);
    const key = idempotencyKey(request);
    const result = site.service.recordPayment(site.actor(session), {
      sessionId: body.sessionId,
      amountPkr: body.amountPkr,
      method: body.method,
      ...(body.reference === undefined ? {} : { reference: body.reference }),
      ...(key === undefined ? {} : { idempotencyKey: key }),
    });
    return reply.status(result.replayed ? 200 : 201).send({
      session: result.session,
      payments: site.service.paymentsForSession(body.sessionId),
      replayed: result.replayed,
    });
  });

  app.post('/exit/close', async (request, reply) => {
    const session = requireSession(request);
    const body = CloseInput.parse(request.body);
    const key = idempotencyKey(request);
    const result = site.service.closeSession(site.actor(session), {
      sessionId: body.sessionId,
      gateId: body.gateId,
      method: body.method,
      ...(body.sightingId === undefined ? {} : { sightingId: body.sightingId }),
      ...(key === undefined ? {} : { idempotencyKey: key }),
    });
    return reply
      .status(result.replayed ? 200 : 201)
      .send({ session: result.session, replayed: result.replayed });
  });

  // ---- exceptions -----------------------------------------------------------------------------

  app.post('/sessions/:sessionId/void', async (request) => {
    const session = requireSession(request);
    requireRole(session, 'void');
    const params = z.object({ sessionId: z.uuid() }).parse(request.params);
    const body = z.object({ reason: z.string().min(3).max(200) }).parse(request.body);
    const key = idempotencyKey(request);
    const result = site.service.voidSession(site.actor(session), {
      sessionId: params.sessionId,
      reason: body.reason,
      ...(key === undefined ? {} : { idempotencyKey: key }),
    });
    return { session: result.session, replayed: result.replayed };
  });

  app.post('/sessions/:sessionId/lost-ticket', async (request) => {
    const session = requireSession(request);
    const params = z.object({ sessionId: z.uuid() }).parse(request.params);
    const body = z
      .object({
        cnicLast4: z
          .string()
          .regex(/^\d{4}$/)
          .optional(),
        phone: z
          .string()
          .regex(/^\+?\d{10,13}$/)
          .optional(),
        note: z.string().max(200).optional(),
      })
      .parse(request.body ?? {});
    const key = idempotencyKey(request);
    const result = site.service.resolveLostTicket(site.actor(session), {
      sessionId: params.sessionId,
      ...(body.cnicLast4 === undefined ? {} : { cnicLast4: body.cnicLast4 }),
      ...(body.phone === undefined ? {} : { phone: body.phone }),
      ...(body.note === undefined ? {} : { note: body.note }),
      ...(key === undefined ? {} : { idempotencyKey: key }),
    });
    return {
      session: result.session,
      quote: quoteOrNull(site, params.sessionId),
      replayed: result.replayed,
    };
  });

  app.post('/plates/correct', async (request) => {
    const session = requireSession(request);
    const body = z
      .object({
        toPlate: z.string().min(2).max(32),
        sessionId: z.uuid().optional(),
        sightingId: z.uuid().optional(),
      })
      .parse(request.body);
    const key = idempotencyKey(request);
    const result = site.service.correctPlate(site.actor(session), {
      toPlate: body.toPlate,
      ...(body.sessionId === undefined ? {} : { sessionId: body.sessionId }),
      ...(body.sightingId === undefined ? {} : { sightingId: body.sightingId }),
      ...(key === undefined ? {} : { idempotencyKey: key }),
    });
    return { plate: result.plate, eventId: result.event.id, replayed: result.replayed };
  });

  // ---- tickets ---------------------------------------------------------------------------------

  app.get('/tickets/:sessionId', async (request) => {
    requireSession(request);
    const params = z.object({ sessionId: z.uuid() }).parse(request.params);
    const ticket = site.service.ticketFor(params.sessionId);
    return { code: ticket.code, serial: ticket.serial, session: ticket.session };
  });

  app.post('/tickets/verify', async (request) => {
    requireSession(request);
    const body = z.object({ code: z.string().min(10).max(400) }).parse(request.body);
    const result = site.service.verifyTicketCode(body.code);
    return result.ok
      ? { ok: true, data: result.data, session: result.session ?? null }
      : { ok: false, reason: result.reason, detail: result.detail ?? null };
  });

  app.post('/tickets/:sessionId/reprint', async (request) => {
    const session = requireSession(request);
    const params = z.object({ sessionId: z.uuid() }).parse(request.params);
    const ticket = site.service.ticketFor(params.sessionId);
    const printed = await site.ticketOutput.print(
      buildTicketDocument({
        lotName: site.config.lotName,
        lotId: site.config.lotId,
        sessionId: ticket.session.session_id,
        plate: ticket.session.plate,
        vehicleType: ticket.session.vehicle_type,
        entryTs: ticket.session.entry_ts,
        qr: ticket.code,
        demo: site.config.demo,
        staffName: session.name,
      }),
    );
    return {
      output: printed.output,
      preview: printed.preview ?? null,
      durationMs: Math.round(printed.durationMs),
    };
  });

  // ---- shifts, staff, devices, tariff ----------------------------------------------------------

  app.post('/shifts/open', async (request, reply) => {
    const session = requireSession(request);
    const body = z
      .object({ openingFloatPkr: z.int().min(0).max(10_000_000), gateId: z.uuid().optional() })
      .parse(request.body ?? {});
    const key = idempotencyKey(request);
    const result = site.service.openShift(site.actor(session), {
      openingFloatPkr: body.openingFloatPkr,
      ...(body.gateId === undefined ? {} : { gateId: body.gateId }),
      ...(key === undefined ? {} : { idempotencyKey: key }),
    });
    return reply
      .status(result.replayed ? 200 : 201)
      .send({ shift: result.shift, replayed: result.replayed });
  });

  app.get('/shifts/current', async (request) => {
    const session = requireSession(request);
    const shift = site.service.openShiftFor(session.staffId);
    return {
      shift: shift ?? null,
      expectedCashPkr: shift ? site.service.shiftCashExpected(shift.shift_id) : null,
    };
  });

  app.post('/shifts/:shiftId/close', async (request) => {
    const session = requireSession(request);
    const params = z.object({ shiftId: z.uuid() }).parse(request.params);
    const body = z.object({ countedCashPkr: z.int().min(0).max(10_000_000) }).parse(request.body);
    const key = idempotencyKey(request);
    const result = site.service.closeShift(site.actor(session), {
      shiftId: params.shiftId,
      countedCashPkr: body.countedCashPkr,
      ...(key === undefined ? {} : { idempotencyKey: key }),
    });
    return { shift: result.shift, replayed: result.replayed };
  });

  app.get('/tariff', async (request) => {
    requireSession(request);
    return { tariff: site.service.currentTariff() };
  });

  app.post('/tariff', async (request, reply) => {
    const session = requireSession(request);
    requireRole(session, 'tariff');
    const body = z
      .object({ tariff: z.unknown(), effectiveFrom: z.number().int().optional() })
      .parse(request.body);
    const result = site.service.publishTariff(
      site.actor(session),
      body.tariff as never,
      body.effectiveFrom ?? Date.now(),
    );
    return reply
      .status(201)
      .send({ eventId: result.event.id, tariff: site.service.currentTariff() });
  });

  app.post('/staff', async (request, reply) => {
    const session = requireSession(request);
    requireRole(session, 'staff');
    const body = z
      .object({
        staffId: z.uuid().optional(),
        name: z.string().min(1).max(80),
        role: z.enum(['attendant', 'supervisor', 'owner', 'admin']),
        pin: z.string().min(4).max(32),
      })
      .parse(request.body);
    const result = site.setStaffPin(site.actor(session), {
      ...(body.staffId === undefined ? {} : { staffId: body.staffId }),
      name: body.name,
      role: body.role,
      pin: body.pin,
    });
    return reply.status(201).send({ staffId: result.event.payload.staffId });
  });

  app.post('/devices', async (request, reply) => {
    const session = requireSession(request);
    requireRole(session, 'devices');
    const body = z
      .object({
        deviceId: z.uuid(),
        deviceType: z.enum(['booth', 'gate', 'server', 'mobile']),
        label: z.string().min(1).max(80),
        publicKeyHex: z.string().regex(/^[0-9a-f]{64}$/),
        status: z.enum(['active', 'suspended', 'retired']).default('active'),
      })
      .parse(request.body);
    const result = site.service.registerDevice({ ...body, registeredBy: session.staffId });
    return reply.status(201).send({ deviceId: result.event.payload.deviceId });
  });

  // ---- events and diagnostics -------------------------------------------------------------------

  app.get('/events', async (request) => {
    requireSession(request);
    const query = z
      .object({
        afterSeq: z.coerce.number().int().min(0).default(0),
        limit: z.coerce.number().int().min(1).max(500).default(100),
      })
      .parse(request.query);
    return {
      events: site.store.list({ afterSeq: query.afterSeq, limit: query.limit }),
      head: site.store.head(),
    };
  });

  app.get('/events/verify', async (request) => {
    requireSession(request);
    return site.verifyEvents();
  });

  /**
   * Live feed. Events carry plates, fees and staff ids, so a socket is authenticated before it
   * receives any of them — and the token is sent as the first *message*, never in the URL, so it
   * cannot end up in an access log or a browser history entry.
   *
   * The feed is a notification channel and nothing more: every message it carries is also available
   * from REST, and the booth re-reads REST after any gap. Missing a message must never lose state.
   */
  app.get('/live', { websocket: true }, (socket) => {
    const client = { send: (data: string) => socket.send(data) };
    let authorized = false;
    socket.send(JSON.stringify({ type: 'hello', lotId: site.config.lotId, authRequired: true }));
    const deadline = setTimeout(() => {
      if (!authorized) socket.close(4401, 'authentication timeout');
    }, 5_000);
    deadline.unref?.();

    socket.on('message', (raw: unknown) => {
      if (authorized) return; // the booth has nothing to tell us; the feed is one-way
      let message: { type?: string; token?: string };
      try {
        message = JSON.parse(String(raw)) as { type?: string; token?: string };
      } catch {
        socket.close(4400, 'expected json');
        return;
      }
      if (message.type !== 'auth' || !site.authenticate(message.token)) {
        socket.close(4401, 'not authorized');
        return;
      }
      authorized = true;
      clearTimeout(deadline);
      clients.add(client);
      client.send(JSON.stringify({ type: 'ready', head: site.store.head() }));
    });

    socket.on('close', () => {
      clearTimeout(deadline);
      clients.delete(client);
    });
    socket.on('error', () => {
      clearTimeout(deadline);
      clients.delete(client);
    });
  });

  // The kiosk is one origin: the site server serves the built booth and its own API, so the browser
  // never makes a cross-origin request and there is no CORS surface to get wrong. In development
  // `ng serve` proxies to this server instead, which keeps the same single-origin assumption.
  if (site.config.boothDir) {
    const root = resolve(site.config.boothDir);
    if (!existsSync(join(root, 'index.html'))) {
      throw new Error(
        `CP_BOOTH_DIR=${root} has no index.html — run \`pnpm --filter @controlpark/booth build\``,
      );
    }
    await app.register(fastifyStatic, { root, index: ['index.html'] });
    // Deep links (/entry, /exit…) are client-side routes: serve the shell and let the router decide.
    app.setNotFoundHandler((request, reply) => {
      if (request.method !== 'GET' || request.url.startsWith('/api')) {
        return reply.status(404).send({
          error: { code: 'not_found', message: `${request.method} ${request.url}` },
          requestId: request.id,
        });
      }
      return reply.sendFile('index.html');
    });
  }

  return app;
}

/**
 * How the site's hand-off to the cloud is going.
 *
 * Three honest states. No cloud configured is not a problem. A cloud that has taken everything is
 * `ok`. Anything else is `degraded` — never `down`, because a site that cannot reach its cloud is
 * still a site that can park cars, and that is the whole point of the outbox.
 *
 * `rejected` is called out separately: events the cloud refused permanently will never leave, and
 * no amount of waiting changes that. It is the one number here that needs a human.
 */
function cloudHealth(
  site: Site,
  outbox: { pending: number; sent: number; acked: number; rejected?: number },
): { status: 'ok' | 'degraded' | 'offline'; detail: string } {
  if (!site.config.cloudUrl) {
    return { status: 'offline', detail: 'no cloud configured — events accumulate locally' };
  }
  const worker = site.sync;
  const rejected = outbox.rejected ?? 0;
  const waiting = outbox.pending + outbox.sent;
  if (rejected > 0) {
    return {
      status: 'degraded',
      detail: `${rejected} event(s) permanently rejected by the cloud — see reconciliation`,
    };
  }
  if (worker?.lastError) {
    return { status: 'degraded', detail: `${waiting} waiting · ${worker.lastError}` };
  }
  if (waiting > 0) return { status: 'degraded', detail: `${waiting} event(s) waiting to sync` };
  return {
    status: 'ok',
    detail: worker?.lastSuccessAt
      ? `up to date (last sync ${new Date(worker.lastSuccessAt).toISOString()})`
      : 'up to date',
  };
}

/** Latest health row for a component, whichever device reported it. */
function pickReported(
  rows: { component: string; status: string; detail: string | null; reportedAt: number }[],
  component: string,
): { status: string; detail: string | null } | undefined {
  const matches = rows
    .filter((row) => row.component === component)
    .sort((a, b) => b.reportedAt - a.reportedAt);
  const latest = matches[0];
  return latest ? { status: latest.status, detail: latest.detail } : undefined;
}

/**
 * Open sessions whose plate is close to `plate` under the OCR-aware distance from the shared parser
 * (`0` and `O` cost half a character, not a whole one). Sorted best-first; ties are kept, because a
 * tie is exactly the case a human has to resolve.
 */
function nearOpenSessions(site: Site, plate: string): { session: SessionRow; distance: number }[] {
  const MAX_DISTANCE = 2;
  return site.service
    .openSessions(200)
    .map((session) => ({ session, distance: plateDistance(plate, session.plate) }))
    .filter((row) => row.distance <= MAX_DISTANCE)
    .sort((a, b) => a.distance - b.distance || b.session.entry_ts - a.session.entry_ts)
    .slice(0, 8);
}

/** The lot's tariff, or null on a site that has not been configured yet (`/site` must still load). */
function safeTariff(site: Site): Tariff | null {
  try {
    return site.service.currentTariff();
  } catch {
    return null;
  }
}

function quoteOrNull(site: Site, sessionId: string): unknown {
  try {
    return site.service.quoteExit(sessionId);
  } catch {
    return null;
  }
}

export type { FastifyInstance, FastifyReply };
