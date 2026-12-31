/**
 * Copy `dist/catalog.v1.json` from the pinned `@kineticflux/runner` package into
 * `src/catalog/catalog.v1.json` so `svc` reads only its committed copy.
 */
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const svcRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(svcRoot, 'node_modules/@kineticflux/runner/dist/catalog.v1.json');
const dst = join(svcRoot, 'src/catalog/catalog.v1.json');

mkdirSync(dirname(dst), { recursive: true });
copyFileSync(src, dst);
const bytes = readFileSync(dst);
const sha256 = createHash('sha256').update(bytes).digest('hex');
console.log(`sync-catalog: copied ${bytes.length} bytes to src/catalog/catalog.v1.json (sha256=${sha256})`);
