import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test as base, expect, type Page } from '@playwright/test';

/**
 * Every browser test gets its own site: its own SQLite file, its own device key, its own port.
 *
 * The server serves the *built* booth from `CP_BOOTH_DIR`, so these tests exercise the real kiosk
 * topology — one origin, no dev proxy, no CORS — rather than a development convenience that would
 * not exist in a plaza. Nothing is mocked: the booth talks HTTP and WebSocket to a real Fastify
 * process writing real signed events to a real database.
 *
 * Sightings arrive the way they do in production, as JSON lines in the ANPR worker's outbox, which
 * the server tails. That keeps the test honest about the one part a laptop cannot have: the camera.
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const BOOTH = resolve(HERE, '..');
const SERVER = resolve(BOOTH, '../server');
export const BOOTH_DIST = join(BOOTH, 'dist/booth/browser');

/** Demo identities. Fixed in the server's config so the booth and the tests agree on them. */
export const PIN_ATTENDANT = '1234';
export const PIN_OWNER = '9999';

export interface SiteOptions {
  /** Point the ESC/POS output at a port nothing listens on, to get a genuinely degraded printer. */
  deadPrinter?: boolean;
  /** Start without the ANPR outbox, the way a site with a broken camera feed starts. */
  withoutAnpr?: boolean;
}

export interface Site {
  url: string;
  port: number;
  directory: string;
  outbox: string;
  /** Writes a reading to the ANPR outbox; the server picks it up within its poll interval. */
  sight(plate: string, options?: { confidence?: number; type?: string; raw?: string }): void;
  /** Signs in over HTTP and returns the token, for setting up state a test does not want to click. */
  token(pin?: string): Promise<string>;
  api(path: string, init?: { method?: string; body?: unknown; token?: string }): Promise<Response>;
  /** Stops the server without deleting its data — for restart and offline tests. */
  kill(): Promise<void>;
  /** Starts it again on the same port and database. */
  restart(): Promise<void>;
}

let portCounter = 0;

function nextPort(workerIndex: number): number {
  portCounter += 1;
  return 18100 + workerIndex * 40 + portCounter;
}

async function waitForHealth(url: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'no attempt made';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${url}/health`);
      if (response.ok) return;
      lastError = `HTTP ${response.status}`;
    } catch (cause) {
      lastError = (cause as Error).message;
    }
    await new Promise((done) => setTimeout(done, 150));
  }
  throw new Error(`site server at ${url} never became healthy: ${lastError}`);
}

function serverEnv(directory: string, port: number, options: SiteOptions): NodeJS.ProcessEnv {
  const outbox = join(directory, 'anpr.jsonl');
  return {
    ...process.env,
    CP_DEMO: '1',
    CP_DB: join(directory, 'site.db'),
    CP_KEY_DIR: join(directory, 'keys'),
    CP_PORT: String(port),
    CP_HOST: '127.0.0.1',
    CP_LOG_LEVEL: 'warn',
    CP_BOOTH_DIR: BOOTH_DIST,
    ...(options.withoutAnpr ? {} : { CP_ANPR_OUTBOX: outbox }),
    // Port 1 on loopback refuses instantly: a printer that is configured but not there.
    ...(options.deadPrinter ? { CP_PRINTER_HOST: '127.0.0.1', CP_PRINTER_PORT: '1' } : {}),
  };
}

export async function startSite(workerIndex: number, options: SiteOptions = {}): Promise<Site> {
  if (!existsSync(join(BOOTH_DIST, 'index.html'))) {
    throw new Error(
      `the booth is not built. Run: pnpm --filter @controlpark/booth build  (expected ${BOOTH_DIST})`,
    );
  }
  const directory = mkdtempSync(join(tmpdir(), 'controlpark-e2e-'));
  const port = nextPort(workerIndex);
  const url = `http://127.0.0.1:${port}`;
  const outbox = join(directory, 'anpr.jsonl');
  const env = serverEnv(directory, port, options);
  if (!options.withoutAnpr) writeFileSync(outbox, '', 'utf8');

  // Staff PINs, the tariff and this device's key — the state a booth needs before anyone signs in.
  const seed = spawnSync(process.execPath, [join(SERVER, 'src/cli/seed-demo.ts')], {
    env,
    cwd: SERVER,
    encoding: 'utf8',
  });
  if (seed.status !== 0) {
    throw new Error(`seeding failed: ${seed.stderr || seed.stdout}`);
  }

  let child: ChildProcess | undefined;
  const launch = async (): Promise<void> => {
    child = spawn(process.execPath, [join(SERVER, 'src/main.ts')], {
      env,
      cwd: SERVER,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString();
      if (text.includes('ERR_') || text.includes('Error')) process.stderr.write(`[site] ${text}`);
    });
    await waitForHealth(url);
  };
  await launch();

  const stop = async (): Promise<void> => {
    if (!child || child.exitCode !== null) return;
    const ended = new Promise<void>((done) => child!.once('exit', () => done()));
    child.kill();
    await Promise.race([ended, new Promise((done) => setTimeout(done, 5_000))]);
  };

  return {
    url,
    port,
    directory,
    outbox,
    sight(plate, sighting = {}) {
      mkdirSync(dirname(outbox), { recursive: true });
      appendFileSync(
        outbox,
        `${JSON.stringify({
          payload: {
            gateId: '01920000-0000-7000-8000-0000000000e1',
            cameraId: 'e2e-entry-cam',
            direction: 'in',
            plate,
            plateRaw: (sighting.raw ?? plate).replace('-', ''),
            confidence: sighting.confidence ?? 940,
            vehicleType: sighting.type ?? 'car',
          },
          decided_at_ms: Date.now(),
        })}\n`,
        'utf8',
      );
    },
    async token(pin = PIN_ATTENDANT) {
      const response = await fetch(`${url}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pin }),
      });
      if (!response.ok) throw new Error(`login failed: ${response.status}`);
      return ((await response.json()) as { token: string }).token;
    },
    async api(path, init = {}) {
      return fetch(`${url}${path}`, {
        method: init.method ?? 'GET',
        headers: {
          ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
    },
    kill: stop,
    async restart() {
      await stop();
      await launch();
    },
  };
}

export const test = base.extend<{ site: Site }>({
  site: async ({}, use, testInfo) => {
    const options: SiteOptions = (testInfo.project.metadata as SiteOptions) ?? {};
    const site = await startSite(testInfo.workerIndex, options);
    await use(site);
    await site.kill();
    rmSync(site.directory, { recursive: true, force: true });
  },
});

/** Signs in through the PIN pad, as an operator does. */
export async function signIn(page: Page, site: Site, pin = PIN_ATTENDANT): Promise<void> {
  await page.goto(site.url);
  await expect(page.getByTestId('pin-display')).toBeVisible();
  for (const digit of pin) await page.getByTestId(`pin-${digit}`).click();
  await page.getByTestId('login-submit').locator('button').click();
  await expect(page.getByTestId('operator-name')).toBeVisible();
}

/** Opens a shift with the given float, through the shift screen. */
export async function openShift(page: Page, float = 2000): Promise<void> {
  await page.getByTestId('nav-shift').click();
  await expect(page.getByTestId('shift-closed')).toBeVisible();
  await page.getByTestId('opening-cash').fill(String(float));
  await page.getByTestId('start-shift').locator('button').click();
  await expect(page.getByTestId('shift-open')).toBeVisible();
}

export { expect };
