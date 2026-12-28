import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  generateDeviceKeyPair,
  publicKeyFromSecret,
  type DeviceKeyPair,
} from '@controlpark/shared';

/**
 * Device identity keys.
 *
 * Every event and every ticket is signed with this key, so it *is* the device's identity: anyone
 * holding it can issue tickets that verify as genuine. The interface exists so the file-backed
 * provider used on a laptop can be swapped for a TPM/secure-element provider on a site box without
 * touching the rest of the server.
 *
 * Production requirement (not met by `FileKeyProvider`): the secret must live in hardware-backed
 * storage or an OS keychain, be generated on the device, and never be copied between devices. A
 * shared key across a fleet would make every device able to forge the others' events.
 */
export interface KeyProvider {
  /** Returns this device's key pair, creating one on first use. */
  deviceKeys(deviceId: string): DeviceKeyPair;
}

export class FileKeyProvider implements KeyProvider {
  private readonly directory: string;

  constructor(directory: string) {
    this.directory = directory;
  }

  deviceKeys(deviceId: string): DeviceKeyPair {
    mkdirSync(this.directory, { recursive: true });
    const path = join(this.directory, `${deviceId}.key`);
    if (existsSync(path)) {
      const secretKeyHex = readFileSync(path, 'utf8').trim();
      if (!/^[0-9a-f]{64}$/.test(secretKeyHex)) {
        throw new Error(`${path} does not contain a 32-byte hex Ed25519 secret key`);
      }
      return { secretKeyHex, publicKeyHex: publicKeyFromSecret(secretKeyHex) };
    }
    const keys = generateDeviceKeyPair();
    writeFileSync(path, `${keys.secretKeyHex}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(path, 0o600);
    } catch {
      // Windows ignores POSIX modes; the directory is still outside the repository.
    }
    return keys;
  }
}

/** For tests: keys live only in memory and disappear with the process. */
export class MemoryKeyProvider implements KeyProvider {
  private readonly keys = new Map<string, DeviceKeyPair>();

  deviceKeys(deviceId: string): DeviceKeyPair {
    const existing = this.keys.get(deviceId);
    if (existing) return existing;
    const created = generateDeviceKeyPair();
    this.keys.set(deviceId, created);
    return created;
  }
}
