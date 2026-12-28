import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  base64UrlToBytes,
  bytesToBase64Url,
  bytesToHex,
  hexToBytes,
  utf8ToBytes,
} from './encoding.ts';

export interface DeviceKeyPair {
  /** 32-byte Ed25519 secret key, hex. Never leaves the device. */
  secretKeyHex: string;
  /** 32-byte Ed25519 public key, hex. Registered with the cloud. */
  publicKeyHex: string;
}

export function generateDeviceKeyPair(): DeviceKeyPair {
  const { secretKey, publicKey } = ed25519.keygen();
  return { secretKeyHex: bytesToHex(secretKey), publicKeyHex: bytesToHex(publicKey) };
}

export function publicKeyFromSecret(secretKeyHex: string): string {
  return bytesToHex(ed25519.getPublicKey(hexToBytes(secretKeyHex)));
}

export function sha256Hex(data: string | Uint8Array): string {
  return bytesToHex(sha256(typeof data === 'string' ? utf8ToBytes(data) : data));
}

/** Signs raw bytes; returns base64url signature (86 chars). */
export function signBytes(message: Uint8Array, secretKeyHex: string): string {
  return bytesToBase64Url(ed25519.sign(message, hexToBytes(secretKeyHex)));
}

/** Verifies a base64url signature. Never throws: malformed input is simply invalid. */
export function verifyBytes(message: Uint8Array, signature: string, publicKeyHex: string): boolean {
  try {
    const sig = base64UrlToBytes(signature);
    if (sig.length !== 64) return false;
    return ed25519.verify(sig, message, hexToBytes(publicKeyHex));
  } catch {
    return false;
  }
}

/** Constant-time comparison for equal-length strings (hashes, tokens). */
export function timingSafeEqualString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
