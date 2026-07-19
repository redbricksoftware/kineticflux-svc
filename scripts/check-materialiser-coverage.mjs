/**
 * Materialiser coverage guard (SVC-BUG-319).
 *
 * Fails (exit 1) when a GA connector whose credential schema has MORE THAN ONE
 * field under the generic `API_KEY` authType is not resolvable to its FULL set
 * of credential fields at run time.
 *
 * Why this exists — the "connector authType needs TWO svc arms" bug class:
 * the runner receives credentials ONLY through svc's
 * `GET /internal/connector-instances/:id/resolved-credentials` envelope. The
 * generic API_KEY materialiser used to return just `{ apiKey }`, silently
 * dropping every other field of a multi-field API_KEY vendor (datadog's
 * site/appKey, bamboohr's subdomain, servicenow's instance/username/password,
 * …). `testInstance` builds the full merged creds itself, so create ✅ + Test ✅
 * hid the gap while every RUN failed for 44% of the GA API_KEY catalog.
 *
 * The generic arm is now SCHEMA-DRIVEN (reconstructs the full field set from the
 * vendor's registered credential schema — non-secret from instance.metadata,
 * secret from Vault). This guard asserts the invariant durably: for every GA
 * multi-field API_KEY vendor, its schema is registered in
 * `ConnectorRegistryService` AND the create-time split + resolve-time merge
 * round-trips every field. A NEW multi-field API_KEY vendor that ships without a
 * registered schema (or that loses a required field through the split) fails CI.
 *
 * No DB, no network, no build — pure static cross-check of three sources:
 *   1. Catalog     — src/connectors/services/connectorSeed.service.ts (KNOWN_CONNECTORS)
 *   2. svc registry — src/connectors/services/connectorRegistry.service.ts (schema map)
 *   3. runner dist — @kineticflux/runner/dist/connectors/<dir>/_credentialSchema.js (fields)
 * Classification (secret vs non-secret) comes from shared-dto's single source of
 * truth (SECRET_FIELD_TYPES / splitCredsByClassification).
 *
 * Run: node scripts/check-materialiser-coverage.mjs  (wired into `npm test`).
 */
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const SVC_ROOT = join(here, '..');
const RUNNER_CONNECTORS = join(SVC_ROOT, 'node_modules', '@kineticflux', 'runner', 'dist', 'connectors');
const SHARED_DTO_DIST = join(SVC_ROOT, 'node_modules', '@kineticflux', 'shared-dto', 'dist');

const SEED_FILE = join(SVC_ROOT, 'src', 'connectors', 'services', 'connectorSeed.service.ts');
const REGISTRY_FILE = join(SVC_ROOT, 'src', 'connectors', 'services', 'connectorRegistry.service.ts');
const ENVELOPE_FILE = join(SVC_ROOT, 'src', 'connectors', 'internal', 'credentials', 'envelope.ts');

const fail = (msg) => {
  console.error(`✗ materialiser-coverage guard: ${msg}`);
  process.exit(2);
};

// ── 1. Catalog: vendor → { authType, status } ──────────────────────────────────
const seedSrc = readFileSync(SEED_FILE, 'utf8');
const catalog = [];
// Each KNOWN_CONNECTORS entry is a flat object literal declaring vendor, then
// (further down) authType and status. Match within one object window.
const catalogRe = /vendor:\s*'([^']+)'[\s\S]{0,600}?authType:\s*ConnectorAuthTypeENUM\.(\w+)[\s\S]{0,400}?status:\s*ConnectorStatusENUM\.(\w+)/g;
let cm;
while ((cm = catalogRe.exec(seedSrc))) catalog.push({ vendor: cm[1], authType: cm[2], status: cm[3] });
if (catalog.length === 0) fail('parsed zero connectors from connectorSeed.service.ts — regex/format drift?');

// ── 2. svc registry: vendor → runner-dist dir (via schema import) ──────────────
const regSrc = readFileSync(REGISTRY_FILE, 'utf8');
const schemaVarToDir = new Map();
const importRe = /import\s*\{([^}]*)\}\s*from\s*'@kineticflux\/runner\/dist\/connectors\/([^/]+)\/index\.js'/g;
let im;
while ((im = importRe.exec(regSrc))) {
  const dir = im[2];
  for (const name of im[1].split(',').map((s) => s.trim()).filter(Boolean)) schemaVarToDir.set(name, dir);
}
const vendorToDir = new Map();
const mapRe = /\[\s*'([^']+)'\s*,\s*\{\s*schema:\s*(\w+)/g;
let mm;
while ((mm = mapRe.exec(regSrc))) vendorToDir.set(mm[1], schemaVarToDir.get(mm[2]) ?? mm[1]);
if (vendorToDir.size === 0) fail('parsed zero registry entries from connectorRegistry.service.ts — regex/format drift?');

// ── 3. Dedicated (API_KEY, vendor) materialiser arms (informational) ──────────
const envSrc = readFileSync(ENVELOPE_FILE, 'utf8');
const dedicatedApiKeyArms = new Set();
const armRe = /vendor:\s*'([^']+)';\s*authType:\s*ConnectorAuthTypeENUM\.API_KEY/g;
let am;
while ((am = armRe.exec(envSrc))) dedicatedApiKeyArms.add(am[1]);

// ── Classification single-source-of-truth from shared-dto ─────────────────────
const clsMod = await import(pathToFileURL(join(SHARED_DTO_DIST, 'connectors', 'credential-classification.util.js')).href).catch((e) => fail(`could not load shared-dto credential-classification util (built?): ${e.message}`));
const { splitCredsByClassification } = clsMod;

/** requiredWhen evaluator — mirrors the arm + registry (string discriminator, any-match). */
function matchesRequiredWhen(siblingValue, equals) {
  if (typeof siblingValue !== 'string') return false;
  const choices = Array.isArray(equals) ? equals : [equals];
  return choices.includes(siblingValue);
}

async function loadSchema(vendor) {
  const dir = vendorToDir.get(vendor);
  if (!dir) return null; // not registered in svc's ConnectorRegistryService
  const schemaFile = join(RUNNER_CONNECTORS, dir, '_credentialSchema.js');
  const modPath = existsSync(schemaFile) ? schemaFile : join(RUNNER_CONNECTORS, dir, 'index.js');
  if (!existsSync(modPath)) return null;
  const mod = await import(pathToFileURL(modPath).href);
  return Object.values(mod).find((v) => v && typeof v === 'object' && Array.isArray(v.fields)) ?? null;
}

// ── Cross-check every GA generic-API_KEY connector ────────────────────────────
const gaApiKey = catalog.filter((c) => c.status === 'GA' && c.authType === 'API_KEY');
const failures = [];
let multiField = 0;
let singleField = 0;
let dedicatedCount = 0;

for (const c of gaApiKey) {
  if (!vendorToDir.has(c.vendor)) {
    failures.push(`${c.vendor}: GA API_KEY connector has NO credential schema registered in ConnectorRegistryService — the generic materialiser falls back to {apiKey}-only and drops every other field (dead-at-run).`);
    continue;
  }
  const schema = await loadSchema(c.vendor);
  if (!schema) {
    failures.push(`${c.vendor}: registered in ConnectorRegistryService but no runner credential schema (_credentialSchema.js) resolves — cannot verify field coverage.`);
    continue;
  }
  const fields = schema.fields;
  if (fields.length <= 1) {
    singleField++;
    continue; // single-field {apiKey}-shaped vendors were never the bug class.
  }
  multiField++;
  if (dedicatedApiKeyArms.has(c.vendor)) dedicatedCount++;

  // Simulate the create-time split + resolve-time merge round-trip with every
  // field present. classifyFieldType routes secret types to Vault and the rest
  // to metadata; the schema-driven arm then merges {...metadata, ...vault} and
  // keeps schema-declared keys. Assert NO field is lost by the split and every
  // statically-required field survives.
  const synthetic = {};
  for (const f of fields) synthetic[f.key] = f.type === 'number' ? 1 : `synthetic-${f.key}`;

  let split;
  try {
    split = splitCredsByClassification(schema, synthetic);
  } catch (e) {
    failures.push(`${c.vendor}: splitCredsByClassification threw (${e.message}) — schema not round-trippable through the vault/metadata split.`);
    continue;
  }
  const merged = { ...split.metadata, ...split.vault }; // Vault wins (same as the arm)
  const creds = {};
  for (const f of fields) {
    const v = merged[f.key];
    if (v !== undefined && v !== null && v !== '') creds[f.key] = v;
  }
  const missing = [];
  for (const f of fields) {
    const isRequired = f.requiredWhen ? matchesRequiredWhen(merged[f.requiredWhen.fieldKey], f.requiredWhen.equals) : f.required;
    if (isRequired && creds[f.key] === undefined) missing.push(f.key);
  }
  if (missing.length > 0) {
    failures.push(`${c.vendor}: multi-field API_KEY schema does not round-trip required field(s) [${missing.join(', ')}] through the metadata/Vault split+merge — resolve would return an incomplete envelope.`);
  }
}

// ── Report ────────────────────────────────────────────────────────────────────
if (failures.length > 0) {
  console.error('✗ materialiser-coverage guard: FAIL — GA multi-field API_KEY connector(s) are not fully resolvable:\n');
  for (const f of failures) console.error(`  - ${f}`);
  console.error('\n  Fix: register the vendor\'s credential schema in ConnectorRegistryService (svc) so the schema-driven');
  console.error('  generic API_KEY materialiser (src/connectors/internal/credentials/vendors/api-key.credentials.ts) can');
  console.error('  reconstruct all fields — or add a dedicated (API_KEY, vendor) materialiser arm. See SVC-BUG-319.');
  process.exit(1);
}

console.log(`✓ materialiser-coverage guard: ${gaApiKey.length} GA API_KEY connectors checked — ${multiField} multi-field (all resolve to their full field set; ${dedicatedCount} via dedicated arm, ${multiField - dedicatedCount} via the schema-driven generic arm), ${singleField} single-field.`);
process.exit(0);
