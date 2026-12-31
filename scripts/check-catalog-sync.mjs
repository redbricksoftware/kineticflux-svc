/**
 * CI gate: verify committed `src/catalog/catalog.v1.json` matches the pinned
 * `@kineticflux/runner` build's `dist/catalog.v1.json` byte-for-byte.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const svcRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(svcRoot, 'node_modules/@kineticflux/runner/dist/catalog.v1.json');
const dst = join(svcRoot, 'src/catalog/catalog.v1.json');

const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

if (!existsSync(src)) {
  console.error(`FAIL check:catalog: missing pinned runner catalog at ${src}`);
  process.exit(1);
}
if (!existsSync(dst)) {
  console.error('FAIL check:catalog: missing src/catalog/catalog.v1.json — run `npm run sync:catalog` and commit it.');
  process.exit(1);
}

const srcHash = sha(src);
const dstHash = sha(dst);
if (srcHash !== dstHash) {
  console.error(`FAIL check:catalog: src/catalog/catalog.v1.json (${dstHash}) does not match pinned runner catalog (${srcHash}). Run \`npm run sync:catalog\` and commit the updated file.`);
  process.exit(1);
}
console.log(`check:catalog OK (sha256=${dstHash})`);
