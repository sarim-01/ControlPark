import { z } from 'zod';

/**
 * Site configuration. Everything comes from the environment so the same build runs as a demo on a
 * laptop and as the site box in a plaza. Identifiers for the demo lot are separate from production
 * (`CP_DEMO=1` also stamps every ticket as DEMO), so a demo slip can never be mistaken for a real one.
 */
export const ConfigSchema = z.object({
  mode: z.enum(['site', 'cloud']).default('site'),
  host: z.string().default('127.0.0.1'),
  port: z.coerce.number().int().min(0).max(65_535).default(8080),
  /** SQLite file. `:memory:` is for tests only — it cannot survive a restart. */
  databasePath: z.string().min(1),
  /** Directory holding this device's Ed25519 secret key (never committed, never logged). */
  keyDir: z.string().min(1),
  orgId: z.uuid(),
  lotId: z.uuid(),
  deviceId: z.uuid(),
  lotName: z.string().min(1).max(80).default('ControlPark Site'),
  demo: z.boolean().default(false),
  /** Where the ANPR worker appends its PlateSighted payloads (JSON lines). Optional: manual mode works without it. */
  anprOutbox: z.string().optional(),
  /**
   * The gates this booth drives. A gate id belongs to the lot's physical layout, so it is
   * configuration, not something a client may invent: the booth reads these from `/site` and sends
   * them back on entry and exit. Unset means the booth can show state but cannot admit a vehicle,
   * which is the correct behaviour for a half-provisioned site.
   */
  gateInId: z.uuid().optional(),
  gateOutId: z.uuid().optional(),
  /** Network thermal printer (ESC/POS over TCP). Unset = digital ticket only. */
  printerHost: z.string().min(1).optional(),
  printerPort: z.coerce.number().int().min(1).max(65_535).default(9100),
  /** Built booth to serve at `/`, making the kiosk a single origin. Unset = API only. */
  boothDir: z.string().min(1).optional(),
  /**
   * Where this site hands its outbox to. Unset means the site never syncs — which is a perfectly
   * good way to run a lot, and exactly how Phases 3 and 4 ran.
   */
  cloudUrl: z.string().url().optional(),
  /** Events per upload. Large enough to drain a long outage quickly, small enough to retry cheaply. */
  syncBatchSize: z.coerce.number().int().min(1).max(1000).default(200),
  /** How often the worker looks for pending events when it has nothing else to do. */
  syncIntervalMs: z.coerce.number().int().min(100).default(2_000),
  /** Shared secret for the cloud ingest, when the cloud requires one. */
  syncToken: z.string().min(8).optional(),
  logLevel: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /** Requests larger than this are rejected before parsing. */
  maxBodyBytes: z.coerce
    .number()
    .int()
    .min(1024)
    .default(256 * 1024),
});

export type Config = z.infer<typeof ConfigSchema>;

const DEMO_IDS = {
  orgId: '01920000-0000-7000-8000-00000000d000',
  lotId: '01920000-0000-7000-8000-00000000d001',
  deviceId: '01920000-0000-7000-8000-00000000d002',
  gateInId: '01920000-0000-7000-8000-0000000000e1',
  gateOutId: '01920000-0000-7000-8000-0000000000e2',
} as const;

/** `exactOptionalPropertyTypes` means an absent gate must be an absent key, not `undefined`. */
function gate(key: 'gateInId' | 'gateOutId', value: string | undefined, fallback?: string) {
  const id = value ?? fallback;
  return id === undefined ? {} : { [key]: id };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const demo = env.CP_DEMO === '1' || env.CP_DEMO === 'true';
  return ConfigSchema.parse({
    mode: env.CP_MODE ?? 'site',
    host: env.CP_HOST ?? '127.0.0.1',
    port: env.CP_PORT ?? 8080,
    databasePath: env.CP_DB ?? (demo ? '.controlpark/demo-site.db' : '.controlpark/site.db'),
    keyDir: env.CP_KEY_DIR ?? '.controlpark/keys',
    orgId: env.CP_ORG_ID ?? (demo ? DEMO_IDS.orgId : undefined),
    lotId: env.CP_LOT_ID ?? (demo ? DEMO_IDS.lotId : undefined),
    deviceId: env.CP_DEVICE_ID ?? (demo ? DEMO_IDS.deviceId : undefined),
    lotName: env.CP_LOT_NAME ?? (demo ? 'ControlPark DEMO Lot' : undefined),
    demo,
    ...(env.CP_ANPR_OUTBOX === undefined ? {} : { anprOutbox: env.CP_ANPR_OUTBOX }),
    ...gate('gateInId', env.CP_GATE_IN, demo ? DEMO_IDS.gateInId : undefined),
    ...gate('gateOutId', env.CP_GATE_OUT, demo ? DEMO_IDS.gateOutId : undefined),
    ...(env.CP_PRINTER_HOST === undefined ? {} : { printerHost: env.CP_PRINTER_HOST }),
    printerPort: env.CP_PRINTER_PORT ?? 9100,
    ...(env.CP_BOOTH_DIR === undefined ? {} : { boothDir: env.CP_BOOTH_DIR }),
    ...(env.CP_CLOUD_URL === undefined ? {} : { cloudUrl: env.CP_CLOUD_URL }),
    syncBatchSize: env.CP_SYNC_BATCH ?? 200,
    syncIntervalMs: env.CP_SYNC_INTERVAL_MS ?? 2_000,
    ...(env.CP_SYNC_TOKEN === undefined ? {} : { syncToken: env.CP_SYNC_TOKEN }),
    logLevel: env.CP_LOG_LEVEL ?? 'info',
    maxBodyBytes: env.CP_MAX_BODY ?? 256 * 1024,
  });
}

/**
 * Cloud configuration.
 *
 * Separate from the site's on purpose: a cloud has no lot, no device and no signing key, and giving
 * it fields it must never use would be an invitation to use them. It holds public keys and other
 * people's evidence, and that is all.
 */
export const CloudConfigSchema = z.object({
  mode: z.literal('cloud'),
  host: z.string().default('127.0.0.1'),
  port: z.coerce.number().int().min(0).max(65_535).default(8090),
  /** PostgreSQL connection string. Never hard-coded. */
  postgresUrl: z.string().min(1),
  /**
   * When set, every ingest call must present it as a bearer token. The real authentication is the
   * Ed25519 signature on each event — a token cannot make a forged event acceptable, and its
   * absence cannot make a genuine one unacceptable. What it buys is that an unauthenticated process
   * on the same network cannot fill the quarantine table with rubbish.
   */
  syncToken: z.string().min(8).optional(),
  logLevel: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /**
   * A batch of 1000 events is roughly 700 KB of JSON, and the point of batching is draining a long
   * outage quickly, so the cloud's body limit is far larger than the booth-facing site's.
   */
  maxBodyBytes: z.coerce
    .number()
    .int()
    .min(1024)
    .default(16 * 1024 * 1024),
});

export type CloudConfig = z.infer<typeof CloudConfigSchema>;

export function loadCloudConfig(env: NodeJS.ProcessEnv = process.env): CloudConfig {
  return CloudConfigSchema.parse({
    mode: 'cloud',
    host: env.CP_CLOUD_HOST ?? '127.0.0.1',
    port: env.CP_CLOUD_PORT ?? 8090,
    postgresUrl: env.CP_PG_URL,
    ...(env.CP_SYNC_TOKEN === undefined ? {} : { syncToken: env.CP_SYNC_TOKEN }),
    logLevel: env.CP_LOG_LEVEL ?? 'info',
    maxBodyBytes: env.CP_MAX_BODY ?? 16 * 1024 * 1024,
  });
}

/**
 * Loads `.env` from the server package if it exists.
 *
 * The local PostgreSQL credential lives there and nowhere else: not in source, not in the
 * repository, not in a committed example with a real password in it. Node reads it natively, so
 * this costs no dependency.
 */
export function loadDotEnv(path = '.env'): boolean {
  try {
    process.loadEnvFile(path);
    return true;
  } catch {
    return false; // absent is normal: every value has an environment-variable form
  }
}

export const DEMO_IDENTIFIERS = DEMO_IDS;
