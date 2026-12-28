import { timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { SyncBatchSchema, type SyncResponse } from '@controlpark/shared';
import type { CloudConfig } from '../config.ts';
import { migrateCloud, type CloudPool } from './db.ts';
import { ingestBatch } from './ingest.ts';
import { reconcileDevice, reconcileAll, listDevices } from './reconcile.ts';

/**
 * The local cloud.
 *
 * It is a separate Fastify process from the site, on a separate port, talking to PostgreSQL instead
 * of SQLite — and in this phase it runs on the same laptop. That is a deployment detail, not an
 * architectural one: nothing here knows or cares whether the site that called it is on this machine
 * or in another city, because it trusts neither.
 */
export interface CloudServerOptions {
  logger?: boolean | object;
}

export async function buildCloudServer(
  config: CloudConfig,
  pool: CloudPool,
  options: CloudServerOptions = {},
): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger ?? { level: config.logLevel },
    bodyLimit: config.maxBodyBytes,
    genReqId: () => crypto.randomUUID(),
  });

  app.setErrorHandler((error, request, reply) => {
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
    request.log.error({ err: error }, 'cloud error');
    const failure = error as { statusCode?: number; message?: string };
    const status = failure.statusCode && failure.statusCode >= 400 ? failure.statusCode : 500;
    return reply.status(status).send({
      error: {
        code: status === 500 ? 'internal' : 'request_failed',
        message: status === 500 ? 'internal error' : (failure.message ?? 'request failed'),
      },
      requestId: request.id,
    });
  });

  /**
   * The bearer token, when configured, keeps unauthenticated traffic off the ingest. It is not what
   * makes an event trustworthy — the signature is — so a site that presents a perfect token still
   * has every one of its events verified from scratch.
   */
  function requireToken(request: FastifyRequest): void {
    if (!config.syncToken) return;
    const header = request.headers.authorization;
    const presented = header?.startsWith('Bearer ') ? header.slice(7) : '';
    const a = Buffer.from(presented);
    const b = Buffer.from(config.syncToken);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      const error = new Error('sync token required') as Error & { statusCode: number };
      error.statusCode = 401;
      throw error;
    }
  }

  app.get('/health', async () => {
    const counts = await pool.query<{ events: string; devices: string; quarantined: string }>(
      `SELECT (SELECT count(*) FROM events)     AS events,
              (SELECT count(*) FROM devices)    AS devices,
              (SELECT count(*) FROM quarantine) AS quarantined`,
    );
    const row = counts.rows[0]!;
    return {
      status: 'ok',
      mode: 'cloud',
      events: Number(row.events),
      devices: Number(row.devices),
      quarantined: Number(row.quarantined),
      uptimeSeconds: Math.round(process.uptime()),
    };
  });

  // ---- provisioning ----------------------------------------------------------------------------
  //
  // Registering a site and its devices is an operator action. In this phase it is an API call made
  // by a setup script; in Phase 7 it becomes part of site provisioning, where the device key is
  // generated on the box and only its public half is ever sent here.

  app.post('/sites', async (request, reply) => {
    requireToken(request);
    const body = z
      .object({ lotId: z.uuid(), orgId: z.uuid(), name: z.string().min(1).max(120) })
      .parse(request.body);
    await pool.query(
      `INSERT INTO sites (lot_id, org_id, name) VALUES ($1, $2, $3)
       ON CONFLICT (lot_id) DO UPDATE SET name = EXCLUDED.name`,
      [body.lotId, body.orgId, body.name],
    );
    return reply.status(201).send({ lotId: body.lotId });
  });

  app.post('/devices', async (request, reply) => {
    requireToken(request);
    const body = z
      .object({
        deviceId: z.uuid(),
        orgId: z.uuid(),
        lotId: z.uuid(),
        publicKeyHex: z.string().regex(/^[0-9a-f]{64}$/),
        label: z.string().max(120).default(''),
        status: z.enum(['active', 'suspended', 'revoked']).default('active'),
      })
      .parse(request.body);

    // A device's key and its owning site are what every later verification rests on. Letting an
    // update silently move a device to another lot would undo the site-isolation guarantee, so a
    // re-registration may change the label and the status and nothing else.
    const existing = await pool.query<{ org_id: string; lot_id: string; public_key: string }>(
      'SELECT org_id, lot_id, public_key FROM devices WHERE device_id = $1',
      [body.deviceId],
    );
    const held = existing.rows[0];
    if (held) {
      if (held.lot_id !== body.lotId || held.org_id !== body.orgId) {
        return reply.status(409).send({
          error: {
            code: 'device_reassignment',
            message: `device ${body.deviceId} already belongs to lot ${held.lot_id}`,
          },
          requestId: request.id,
        });
      }
      if (held.public_key !== body.publicKeyHex) {
        return reply.status(409).send({
          error: {
            code: 'key_rotation_unsupported',
            message: 'a device key change must be an explicit, audited operation (Phase 7)',
          },
          requestId: request.id,
        });
      }
      await pool.query('UPDATE devices SET label = $2, status = $3 WHERE device_id = $1', [
        body.deviceId,
        body.label,
        body.status,
      ]);
      return reply.status(200).send({ deviceId: body.deviceId, updated: true });
    }

    await pool.query(
      `INSERT INTO devices (device_id, org_id, lot_id, public_key, label, status)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [body.deviceId, body.orgId, body.lotId, body.publicKeyHex, body.label, body.status],
    );
    await pool.query(
      'INSERT INTO device_watermarks (device_id) VALUES ($1) ON CONFLICT DO NOTHING',
      [body.deviceId],
    );
    return reply.status(201).send({ deviceId: body.deviceId, updated: false });
  });

  // ---- ingest ----------------------------------------------------------------------------------

  app.post('/sync/events', async (request, reply) => {
    requireToken(request);
    const batch = SyncBatchSchema.parse(request.body);
    const result: SyncResponse = await ingestBatch(pool, batch);
    request.log.info(
      {
        batchId: batch.batchId,
        deviceId: batch.deviceId,
        events: batch.events.length,
        accepted: result.accepted,
        alreadyReceived: result.alreadyReceived,
        rejected: result.rejected,
        durationMs: result.durationMs,
      },
      'batch ingested',
    );
    // 200 even when some events were rejected: the *batch* was processed successfully, and the
    // per-event outcomes are the answer. A 4xx here would tell the site to retry events that can
    // never succeed.
    return reply.status(200).send(result);
  });

  // ---- reconciliation and diagnostics ----------------------------------------------------------

  app.get('/devices', async (request) => {
    requireToken(request);
    return { devices: await listDevices(pool) };
  });

  app.get('/reconcile', async (request) => {
    requireToken(request);
    return reconcileAll(pool);
  });

  app.get('/reconcile/:deviceId', async (request) => {
    requireToken(request);
    const params = z.object({ deviceId: z.uuid() }).parse(request.params);
    return reconcileDevice(pool, params.deviceId);
  });

  app.get('/quarantine', async (request) => {
    requireToken(request);
    const query = z
      .object({
        limit: z.coerce.number().int().min(1).max(500).default(100),
        deviceId: z.uuid().optional(),
      })
      .parse(request.query);
    const rows = await pool.query(
      `SELECT id, event_id, device_id, lot_id, seq, reason, detail, batch_id,
              extract(epoch from received_at) * 1000 AS received_at
       FROM quarantine
       WHERE ($2::text IS NULL OR device_id = $2)
       ORDER BY id DESC LIMIT $1`,
      [query.limit, query.deviceId ?? null],
    );
    return { quarantined: rows.rows };
  });

  app.get('/events', async (request) => {
    requireToken(request);
    const query = z
      .object({
        lotId: z.uuid().optional(),
        deviceId: z.uuid().optional(),
        afterSeq: z.coerce.number().int().min(0).default(0),
        limit: z.coerce.number().int().min(1).max(500).default(100),
      })
      .parse(request.query);
    const rows = await pool.query(
      `SELECT event_id, org_id, lot_id, device_id, seq, type, v, ts, prev_hash, hash, payload
       FROM events
       WHERE ($1::uuid IS NULL OR lot_id = $1)
         AND ($2::uuid IS NULL OR device_id = $2)
         AND seq > $3
       ORDER BY device_id, seq LIMIT $4`,
      [query.lotId ?? null, query.deviceId ?? null, query.afterSeq, query.limit],
    );
    return { events: rows.rows };
  });

  return app;
}

/** Opens the database, applies migrations and starts listening. Used by `main.ts` in cloud mode. */
export async function startCloud(config: CloudConfig, pool: CloudPool): Promise<FastifyInstance> {
  const migration = await migrateCloud(pool);
  const app = await buildCloudServer(config, pool);
  await app.listen({ host: config.host, port: config.port });
  app.log.info(
    { schema: migration.to, applied: migration.applied, port: config.port },
    'cloud ready',
  );
  return app;
}
