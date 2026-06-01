/**
 * Enum-drift guard.
 *
 * Fails (exit 1) if any shared-dto enum value is missing from the corresponding
 * Postgres enum type on a freshly-migrated database.
 *
 * Why: TypeORM does NOT auto-sync TS enum extensions to Postgres. Adding a value
 * to a shared-dto enum (e.g. a new connector authType) requires a manual
 * `ALTER TYPE … ADD VALUE` migration. Without it, a fresh `migration:run` deploy
 * boots with a stale enum and ConnectorSeed — or any insert of the new value —
 * fails, so svc won't start. The dev DB hides this because it was built with
 * `synchronize`. See project memory `squashed-baseline-enum-drift`. This guard
 * runs in CI against a migrated test DB so a connector PR can't merge without
 * its ALTER TYPE migration.
 *
 * Matching: Postgres enum *type* names (e.g. `connectors_authtype_enum`) are
 * derived by TypeORM from table+column, not from the TS enum name, so we pair
 * each pg_enum with the shared-dto enum whose value SET overlaps most (Jaccard
 * ≥ MATCH_THRESHOLD). Pairs below the threshold are treated as unrelated noise
 * (the audit memory notes J≈0 mispairings like alerts/secret_access_logs).
 *
 * Reads DB connection from the standard DB_* env vars (same as data-source.ts).
 */
import { config as loadEnv } from 'dotenv';
import pg from 'pg';
import { readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Load .env for local runs (same as data-source.ts); a no-op in CI, where the
// DB_* vars are set directly and dotenv won't override an already-set value.
loadEnv();

const { Client } = pg;
const MATCH_THRESHOLD = 0.5;
const here = dirname(fileURLToPath(import.meta.url));
const SHARED_DTO_DIST = join(here, '..', 'node_modules', '@kineticflux', 'shared-dto', 'dist');

function findEnumFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...findEnumFiles(p));
    else if (name.endsWith('.enum.js')) out.push(p);
  }
  return out;
}

/** A TS string enum compiles to an object whose every value is a string. */
function isStringEnum(v) {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const entries = Object.entries(v);
  return entries.length > 0 && entries.every(([k, val]) => typeof k === 'string' && typeof val === 'string');
}

function jaccard(a, b) {
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

// 1. Collect every string-enum exported by shared-dto.
const tsEnums = [];
for (const file of findEnumFiles(SHARED_DTO_DIST)) {
  let mod;
  try {
    mod = await import(pathToFileURL(file).href);
  } catch {
    continue; // a non-importable file should not break the guard
  }
  for (const [exportName, val] of Object.entries(mod)) {
    if (isStringEnum(val)) tsEnums.push({ name: exportName, values: new Set(Object.values(val)) });
  }
}
if (tsEnums.length === 0) {
  console.error('✗ enum-drift guard: found no shared-dto enums to check — is the package built?');
  process.exit(2);
}

// 2. Query every Postgres enum type and its values.
const client = new Client({
  host: process.env.DB_HOST ?? 'localhost',
  port: Number(process.env.DB_PORT ?? 5432),
  user: process.env.DB_USER ?? 'postgres',
  password: process.env.DB_PASSWORD ?? 'postgres',
  database: process.env.DB_NAME ?? 'kineticflux',
});
await client.connect();
// enumlabel is the Postgres `name` type; cast to text so node-postgres parses
// the aggregate into a JS string[] rather than handing back a raw array literal.
const { rows } = await client.query(
  `SELECT t.typname AS name, array_agg(e.enumlabel::text) AS values
     FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid
    GROUP BY t.typname`,
);
await client.end();

// 3. Pair each pg_enum with its best-matching shared-dto enum and diff.
const drift = [];
for (const row of rows) {
  const pgValues = new Set(row.values);
  let best = null;
  let bestJ = 0;
  for (const ts of tsEnums) {
    const j = jaccard(ts.values, pgValues);
    if (j > bestJ) {
      bestJ = j;
      best = ts;
    }
  }
  if (!best || bestJ < MATCH_THRESHOLD) continue;
  const missing = [...best.values].filter((v) => !pgValues.has(v)).sort();
  if (missing.length > 0) drift.push({ pgEnum: row.name, tsEnum: best.name, jaccard: bestJ.toFixed(2), missing });
}

if (drift.length === 0) {
  console.log(`✓ enum-drift guard: ${rows.length} Postgres enums checked against ${tsEnums.length} shared-dto enums — no missing values.`);
  process.exit(0);
}

console.error('✗ enum-drift guard: Postgres enum(s) are missing values declared in shared-dto.');
console.error('  A shared-dto enum was extended without an `ALTER TYPE … ADD VALUE` migration,');
console.error('  so a fresh `migration:run` deploy would fail to seed/insert those values.\n');
for (const d of drift) {
  console.error(`  ${d.pgEnum}  (matched ${d.tsEnum}, J=${d.jaccard})`);
  console.error(`    missing: ${d.missing.join(', ')}`);
}
console.error('\n  Fix: add an ALTER TYPE migration (see AddMongoDbAndWoocommerceAuthTypes for the pattern).');
process.exit(1);
