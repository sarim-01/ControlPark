import { mkdirSync, writeFileSync } from 'node:fs';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../src/api/server.ts';
import { projectionSnapshot, rebuildProjections } from '../src/projections/index.ts';
import { connectLive, createHarness, GATE_IN, sighting, type Harness } from './helpers.ts';

let harness: Harness;
let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
  await harness?.close();
});

interface Timing {
  operation: string;
  n: number;
  p50: number;
  p95: number;
  max: number;
}

function measure(
  operation: string,
  n: number,
  fn: (index: number) => void | Promise<void>,
): Promise<Timing> {
  return (async () => {
    const samples: number[] = [];
    for (let index = 0; index < n; index++) {
      const started = performance.now();
      await fn(index);
      samples.push(performance.now() - started);
    }
    samples.sort((a, b) => a - b);
    const at = (q: number) =>
      Number(samples[Math.min(samples.length - 1, Math.floor(q * samples.length))]!.toFixed(2));
    return {
      operation,
      n,
      p50: at(0.5),
      p95: at(0.95),
      max: Number(samples[samples.length - 1]!.toFixed(2)),
    };
  })();
}

const report: Timing[] = [];
const collected: Timing[] = [];
afterEach(() => {
  collected.push(...report);
  report.length = 0;
});

// Written to a file so the numbers quoted in the phase report come from a run anyone can repeat.
afterAll(() => {
  mkdirSync('reports', { recursive: true });
  const payload = {
    measuredAt: new Date().toISOString(),
    platform: process.platform,
    node: process.version,
    timings: collected,
  };
  writeFileSync('reports/phase3-performance.json', JSON.stringify(payload, null, 1));
});

describe('site performance (dev laptop, SQLite WAL + synchronous=FULL)', () => {
  it('appends signed events and answers booth queries fast enough to feel instant', async () => {
    harness = await createHarness();
    app = await buildServer(harness.site, { logger: false });
    const login = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { pin: '1234' },
    });
    const headers = { authorization: `Bearer ${login.json().token}` };

    report.push(
      await measure(
        'event append (PlateSighted)',
        200,
        (i) => void harness.site.service.recordSighting(sighting(`MNA-${1000 + i}`)),
      ),
    );

    const sessions: string[] = [];
    report.push(
      await measure('confirm entry (session + ticket)', 100, (i) => {
        const result = harness.site.service.confirmEntry(harness.attendant, {
          plate: `LEB-${2000 + i}`,
          vehicleType: 'car',
          gateId: GATE_IN,
          entryTs: Date.now() - 30 * 60_000,
        });
        sessions.push(result.session.session_id);
      }),
    );

    report.push(
      await measure(
        'ticket sign + encode',
        200,
        (i) => void harness.site.service.ticketFor(sessions[i % sessions.length]!),
      ),
    );
    report.push(
      await measure(
        'fee calculation',
        500,
        (i) => void harness.site.service.quoteExit(sessions[i % sessions.length]!),
      ),
    );
    report.push(
      await measure(
        'payment (event + projection)',
        100,
        (i) =>
          void harness.site.service.recordPayment(harness.attendant, {
            sessionId: sessions[i]!,
            amountPkr: 50,
            method: 'cash',
          }),
      ),
    );
    report.push(
      await measure(
        'close session',
        100,
        (i) =>
          void harness.site.service.closeSession(harness.attendant, {
            sessionId: sessions[i]!,
            gateId: GATE_IN,
            method: 'plate',
          }),
      ),
    );
    report.push(
      await measure('GET /entry/pending (API)', 100, async () => {
        await app!.inject({ method: 'GET', url: '/entry/pending', headers });
      }),
    );
    report.push(
      await measure('POST /entry/confirm (API + print)', 50, async (i) => {
        await app!.inject({
          method: 'POST',
          url: '/entry/confirm',
          headers,
          payload: { plate: `RIY-${3000 + i}`, vehicleType: 'car', gateId: GATE_IN },
        });
      }),
    );

    const events = harness.site.store.list({ limit: 100_000 });
    const rebuild = await measure('projection rebuild (whole log)', 1, () => {
      rebuildProjections(harness.site.db, events);
    });
    report.push({ ...rebuild, operation: `projection rebuild (${events.length} events)` });

    // The plan's budget for the operator-visible path is 300 ms to persist and start printing.
    const confirm = report.find((t) => t.operation.startsWith('POST /entry/confirm'))!;
    expect(confirm.p95).toBeLessThan(300);
    const append = report.find((t) => t.operation.startsWith('event append'))!;
    expect(append.p95).toBeLessThan(50); // an fsync per event, so this is disk-bound
    expect((projectionSnapshot(harness.site.db).sessions ?? []).length).toBeGreaterThan(100);
  });

  it('delivers a live event to a connected booth in a few milliseconds', async () => {
    harness = await createHarness();
    app = await buildServer(harness.site, { logger: false });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const login = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { pin: '1234' },
    });
    const socket = await connectLive(port, login.json().token);

    const latencies: number[] = [];
    for (let index = 0; index < 20; index++) {
      const arrival = new Promise<number>((resolve) => {
        const onMessage = (event: MessageEvent) => {
          const message = JSON.parse(String(event.data));
          if (message.event?.type === 'PlateSighted') {
            socket.removeEventListener('message', onMessage);
            resolve(performance.now());
          }
        };
        socket.addEventListener('message', onMessage);
      });
      const sent = performance.now();
      harness.site.service.recordSighting(sighting(`MNA-${4000 + index}`));
      latencies.push((await arrival) - sent);
    }
    socket.close();
    latencies.sort((a, b) => a - b);
    report.push({
      operation: 'WebSocket propagation',
      n: latencies.length,
      p50: Number(latencies[10]!.toFixed(2)),
      p95: Number(latencies[18]!.toFixed(2)),
      max: Number(latencies[19]!.toFixed(2)),
    });
    expect(latencies[18]!).toBeLessThan(100);
  });
});
