import { v7 as uuidv7, validate, version } from 'uuid';

/** Time-ordered, globally unique id used for every entity and event (idempotency key). */
export function newId(): string {
  return uuidv7();
}

export function isUuidV7(value: string): boolean {
  return validate(value) && version(value) === 7;
}

/** Milliseconds since epoch embedded in a UUIDv7. */
export function uuidV7Timestamp(id: string): number {
  return Number.parseInt(id.replaceAll('-', '').slice(0, 12), 16);
}
