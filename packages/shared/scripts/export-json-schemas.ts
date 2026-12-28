/**
 * Exports JSON Schemas of event payloads produced outside TypeScript, so other languages validate
 * against the same contract. Currently: the PlateSighted payload emitted by the Python ANPR service.
 *
 *   node packages/shared/scripts/export-json-schemas.ts
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { PayloadSchemas } from '../src/events.ts';

const outDir = fileURLToPath(new URL('../../../test-vectors/schemas/', import.meta.url));
mkdirSync(outDir, { recursive: true });
const schema = z.toJSONSchema(PayloadSchemas.PlateSighted, { target: 'draft-2020-12' });
const target = `${outDir}plate-sighted-payload.schema.json`;
writeFileSync(target, `${JSON.stringify(schema, null, 2)}\n`);
process.stdout.write(`wrote ${target}\n`);
