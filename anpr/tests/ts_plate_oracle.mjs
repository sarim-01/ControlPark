// Reference oracle for tests/test_plates.py: runs the TypeScript plate parser (packages/shared) on the
// JSON array of strings given on stdin and prints the results as JSON. Node >= 24 strips TS types natively.
import { pathToFileURL } from 'node:url';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const plate = await import(pathToFileURL(resolve(here, '../../packages/shared/src/plate.ts')).href);

let input = '';
for await (const chunk of process.stdin) input += chunk;
const { raws, pairs } = JSON.parse(input);

const parsed = raws.map((raw) => plate.parsePlate(raw));
const distances = pairs.map(([a, b]) => plate.plateDistance(a, b));
process.stdout.write(JSON.stringify({ parsed, distances }));
