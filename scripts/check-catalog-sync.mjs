/**
 * CI gate: validate committed `src/catalog/catalog.v1.json` locally and verify
 * byte-for-byte SHA-256 equality with `catalog/catalog.v1.json` of the exact runner
 * commit pinned in `runner.commit` (fetched from the public GitHub repository,
 * or from a local override via CLI arg / `RUNNER_CATALOG_PATH`).
 *
 * In CI (`CI=true`/`1`), a network failure fails hard. Locally without network,
 * it prints a clear message explaining that the remote check was skipped while
 * keeping local structural validation enforced.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const svcRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const pinFile = join(svcRoot, 'runner.commit');
const dst = join(svcRoot, 'src/catalog/catalog.v1.json');
const localSrc = process.argv[2] || process.env.RUNNER_CATALOG_PATH || '';
const isCi = process.env.CI === 'true' || process.env.CI === '1';

const sha = (buf) => createHash('sha256').update(buf).digest('hex');

if (!existsSync(dst)) {
  console.error('FAIL check:catalog: missing src/catalog/catalog.v1.json — run `npm run sync:catalog` and commit it.');
  process.exit(1);
}

const dstBytes = readFileSync(dst);
const dstHash = sha(dstBytes);

let parsed;
try {
  parsed = JSON.parse(dstBytes.toString('utf8'));
} catch (err) {
  console.error(`FAIL check:catalog: invalid JSON in src/catalog/catalog.v1.json: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

if (parsed?.schemaVersion !== 1 || !Array.isArray(parsed.manifests) || parsed.manifests.length === 0 || !Array.isArray(parsed.credentialSchemas) || parsed.credentialSchemas.length === 0 || !Array.isArray(parsed.loadOptions) || parsed.loadOptions.length === 0) {
  console.error('FAIL check:catalog: src/catalog/catalog.v1.json is missing required schemaVersion=1, manifests, credentialSchemas, or loadOptions arrays.');
  process.exit(1);
}

const topKeys = Object.keys(parsed);
const sortedTopKeys = [...topKeys].sort();
if (topKeys.some((k, i) => k !== sortedTopKeys[i])) {
  console.error(`FAIL check:catalog: top-level keys are not in canonical sorted order (${topKeys.join(', ')})`);
  process.exit(1);
}

if (localSrc) {
  if (!existsSync(localSrc)) {
    console.error(`FAIL check:catalog: missing runner catalog at ${localSrc}`);
    process.exit(1);
  }
  const srcHash = sha(readFileSync(localSrc));
  if (srcHash !== dstHash) {
    console.error(`FAIL check:catalog: src/catalog/catalog.v1.json (${dstHash}) does not match runner catalog (${srcHash}). Run \`npm run sync:catalog -- ${localSrc}\` and commit the updated file.`);
    process.exit(1);
  }
  console.log(`check:catalog OK (matched ${localSrc}, sha256=${dstHash})`);
  process.exit(0);
}

if (!existsSync(pinFile)) {
  console.error('FAIL check:catalog: missing runner.commit at repository root.');
  process.exit(1);
}
const commit = readFileSync(pinFile, 'utf8').trim();
if (!/^[0-9a-f]{40}$/.test(commit)) {
  console.error(`FAIL check:catalog: invalid commit SHA in runner.commit: "${commit}" (expected 40 lowercase hex chars).`);
  process.exit(1);
}

const url = process.env.RUNNER_CATALOG_URL || `https://raw.githubusercontent.com/redbricksoftware/kineticflux-runner/${commit}/catalog/catalog.v1.json`;
let srcBytes;
try {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  srcBytes = Buffer.from(await res.arrayBuffer());
} catch (err) {
  const detail = err instanceof Error ? err.message : String(err);
  if (isCi) {
    console.error(`FAIL check:catalog: could not fetch pinned runner catalog at ${url} (${detail})`);
    process.exit(1);
  }
  console.log(`check:catalog OK (local validation only; could not reach ${url}: ${detail}. Set CI=true or RUNNER_CATALOG_PATH to enforce byte-for-byte match, sha256=${dstHash})`);
  process.exit(0);
}

const srcHash = sha(srcBytes);
if (srcHash !== dstHash) {
  console.error(`FAIL check:catalog: src/catalog/catalog.v1.json (${dstHash}) does not match pinned runner ${commit} (${srcHash}). Run \`npm run sync:catalog\` and commit the updated file.`);
  process.exit(1);
}
console.log(`check:catalog OK (matched runner ${commit}, sha256=${dstHash})`);
