import { loadConfig, loadDotEnv } from '../config.ts';
import { FileKeyProvider } from '../keys.ts';
import { publicKeyFromSecret } from '@controlpark/shared';

/**
 * Registers this site and its device with the local cloud.
 *
 *   CP_DEMO=1 CP_CLOUD_URL=http://127.0.0.1:8090 \
 *     pnpm --filter @controlpark/server cloud:register
 *
 * Only the *public* half of the device key is sent. The secret never leaves the site box, which is
 * what makes the cloud's verification meaningful: it can check that an event came from this device
 * and it could not forge one if it wanted to.
 *
 * In Phase 7 this becomes part of site provisioning, where the key is generated on the box during
 * install and registered once, by an operator, against an audited device list.
 */
loadDotEnv();
const config = loadConfig();
const cloudUrl = process.env.CP_CLOUD_URL ?? 'http://127.0.0.1:8090';
const token = process.env.CP_SYNC_TOKEN;

const keys = new FileKeyProvider(config.keyDir).deviceKeys(config.deviceId);
const publicKeyHex = publicKeyFromSecret(keys.secretKeyHex);

async function post(path: string, body: unknown): Promise<{ status: number; text: string }> {
  const response = await fetch(`${cloudUrl}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, text: await response.text() };
}

console.log(`\nregistering with ${cloudUrl}`);
try {
  const site = await post('/sites', {
    lotId: config.lotId,
    orgId: config.orgId,
    name: config.lotName,
  });
  console.log(`  site    ${config.lotName} (${config.lotId.slice(0, 8)}…) → ${site.status}`);

  const device = await post('/devices', {
    deviceId: config.deviceId,
    orgId: config.orgId,
    lotId: config.lotId,
    publicKeyHex,
    label: `${config.lotName} site server`,
  });
  if (device.status >= 400) {
    console.error(`  device  REFUSED ${device.status}: ${device.text}`);
    process.exitCode = 1;
  } else {
    console.log(`  device  ${config.deviceId.slice(0, 8)}… → ${device.status}`);
    console.log(`  key     ${publicKeyHex.slice(0, 16)}… (public half only)\n`);
  }
} catch (error) {
  console.error(`\ncannot reach the cloud at ${cloudUrl}: ${(error as Error).message}`);
  console.error('start it with: CP_MODE=cloud pnpm --filter @controlpark/server cloud\n');
  process.exitCode = 1;
}
