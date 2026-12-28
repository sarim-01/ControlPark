import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../test-vectors/', import.meta.url));

export function loadVector<T>(name: string): T {
  return JSON.parse(readFileSync(`${root}${name}`, 'utf8')) as T;
}

/** RFC 8032 test vector 1 key pair: deterministic signatures for golden tests. */
export const TEST_SECRET_KEY = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60';
export const TEST_PUBLIC_KEY = 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a';

export const IDS = {
  org: '01920000-0000-7000-8000-00000000000a',
  lot: '01920000-0000-7000-8000-00000000000b',
  device: '01920000-0000-7000-8000-00000000000c',
  gate: '01920000-0000-7000-8000-00000000000d',
  staff: '01920000-0000-7000-8000-00000000000e',
  shift: '01920000-0000-7000-8000-00000000000f',
  tariff: '01920000-0000-7000-8000-000000000001',
  session: '01920000-0000-7000-8000-000000000010',
} as const;
