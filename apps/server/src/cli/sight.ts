import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { loadConfig } from '../config.ts';

/**
 * Stands in for the camera.
 *
 * It writes one line to the ANPR worker's JSON-lines outbox — exactly what the Python worker writes
 * — and the running site server tails that file, turns it into a `PlateSighted` event and pushes it
 * to the booth's live feed. So a demo without a camera still exercises the real adapter, the real
 * event path and the real socket; the only thing standing in is the detector.
 *
 *   CP_DEMO=1 CP_ANPR_OUTBOX=.controlpark/anpr.jsonl \
 *     pnpm --filter @controlpark/server site:sight MNA-1234 [--confidence 940] [--out]
 *
 * It never writes to the database. A tool that could inject events behind the server's back would
 * be a hole in the only property that makes this system worth anything.
 */
const config = loadConfig({ ...process.env, CP_DEMO: process.env.CP_DEMO ?? '1' });
const outbox = config.anprOutbox ?? '.controlpark/anpr.jsonl';

const args = process.argv.slice(2);
const plate = (args.find((value) => !value.startsWith('--')) ?? 'MNA-1234').toUpperCase();
const flag = (name: string): string | undefined => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
};
const direction = args.includes('--out') ? 'out' : 'in';
const gateId = direction === 'in' ? config.gateInId : config.gateOutId;
if (!gateId) {
  console.error(`no ${direction === 'in' ? 'CP_GATE_IN' : 'CP_GATE_OUT'} configured`);
  process.exit(1);
}

const confidence = Number(flag('confidence') ?? 940);
const record = {
  payload: {
    gateId,
    cameraId: flag('camera') ?? `demo-${direction === 'in' ? 'entry' : 'exit'}-cam`,
    direction,
    // A real reading from the worker is normalized where possible and raw where not.
    plate: args.includes('--unreadable') ? null : plate,
    plateRaw: (flag('raw') ?? plate).replace('-', ''),
    confidence: Math.max(0, Math.min(1000, Math.round(confidence))),
    vehicleType: flag('type') ?? 'car',
  },
  decided_at_ms: Date.now(),
};

mkdirSync(dirname(outbox), { recursive: true });
appendFileSync(outbox, `${JSON.stringify(record)}\n`, 'utf8');
console.log(
  `sighted ${plate} at the ${direction === 'in' ? 'entry' : 'exit'} gate ` +
    `(${Math.round(confidence / 10)}% confidence) → ${outbox}`,
);
