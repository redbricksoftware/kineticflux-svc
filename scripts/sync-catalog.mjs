/**
 * Sync `src/catalog/catalog.v1.json` from the exact runner commit pinned in
 * `runner.commit` (fetched from the public GitHub repository), or from a local
 * override passed via CLI argument or `RUNNER_CATALOG_PATH`.
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const svcRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const pinFile = join(svcRoot, 'runner.commit');
const dst = join(svcRoot, 'src/catalog/catalog.v1.json');
const localSrc = process.argv[2] || process.env.RUNNER_CATALOG_PATH || '';

function readPinnedCommit() {
  if (!existsSync(pinFile)) {
    throw new Error('Missing runner.commit at repository root.');
  }
  const sha = readFileSync(pinFile, 'utf8').trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error(`Invalid commit SHA in runner.commit: "${sha}" (expected 40 lowercase hex chars).`);
  }
  return sha;
}

function assertValidCatalog(bytes) {
  const parsed = JSON.parse(bytes.toString('utf8'));
  if (parsed?.schemaVersion !== 1 || !Array.isArray(parsed.manifests) || parsed.manifests.length === 0 || !Array.isArray(parsed.credentialSchemas) || parsed.credentialSchemas.length === 0 || !Array.isArray(parsed.loadOptions) || parsed.loadOptions.length === 0) {
    throw new Error('Fetched catalog.v1.json is missing required schemaVersion=1, manifests, credentialSchemas, or loadOptions arrays.');
  }
}

mkdirSync(dirname(dst), { recursive: true });
let bytes;
let sourceLabel;

if (localSrc) {
  if (!existsSync(localSrc)) {
    console.error(`sync-catalog: source file not found: ${localSrc}`);
    process.exit(1);
  }
  bytes = readFileSync(localSrc);
  assertValidCatalog(bytes);
  copyFileSync(localSrc, dst);
  sourceLabel = localSrc;
} else {
  const commit = readPinnedCommit();
  const url = process.env.RUNNER_CATALOG_URL || `https://raw.githubusercontent.com/redbricksoftware/kineticflux-runner/${commit}/catalog/catalog.v1.json`;
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) {
    console.error(`sync-catalog: failed to fetch ${url} (HTTP ${res.status})`);
    process.exit(1);
  }
  bytes = Buffer.from(await res.arrayBuffer());
  assertValidCatalog(bytes);
  writeFileSync(dst, bytes);
  sourceLabel = url;
}

const sha256 = createHash('sha256').update(bytes).digest('hex');
console.log(`sync-catalog: wrote ${bytes.length} bytes from ${sourceLabel} to src/catalog/catalog.v1.json (sha256=${sha256})`);
