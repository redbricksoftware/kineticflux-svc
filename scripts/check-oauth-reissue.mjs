/**
 * OAuth-secret reissue guard (SVC-BUG-244).
 *
 * Fails (exit 1) when a non-Slack OAuth callback service persists its OAuth
 * SecretRef through the plain `secretRefService.create(...)` path instead of
 * `secretRefService.reissueActive(...)`.
 *
 * Why this exists — the OAuth-reconnect 500 bug class: every non-Slack OAuth
 * callback derives a DETERMINISTIC (often constant) SecretRef name from a stable
 * vendor identity (`Zendesk OAuth — <subdomain>`, `Intercom OAuth`, …). A plain
 * `create()` unconditionally INSERTs an `isActive=true` row, so the SECOND
 * connect of the same account collides on the partial unique index
 * `UQ_secret_refs_org_name (organizationId, name) WHERE isActive=true` →
 * QueryFailedError → 500. Because v1 does NOT auto-refresh tokens, reconnect is
 * the ONLY token-recovery path after a revoked/expired token, so that 500
 * strands the account permanently. `reissueActive()` retires the prior active
 * ref + inserts the new one atomically, freeing the (org, name) slot first.
 *
 * Slack is the reference-correct exception: it inlines `markInactive` + `create`
 * inside its own `dataSource.transaction`, which is equally safe. The guard
 * therefore ALLOWS `create()` in slackOauth.service.ts but ASSERTS that file
 * still carries both `markInactive` and `dataSource.transaction`.
 *
 * No DB, no network, no build — a pure static scan of the OAuth service files.
 * Run: node scripts/check-oauth-reissue.mjs  (wired into `npm test` via pretest).
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const SVC_ROOT = join(here, '..');
const SERVICES_DIR = join(SVC_ROOT, 'src', 'connectors', 'services');

/** Strip block + line comments so a comment can never mask (or fake) a call. */
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

// Every OAuth callback service (concrete vendors + the shared bases), excluding specs.
const oauthFiles = readdirSync(SERVICES_DIR)
  .filter((f) => /Oauth.*\.service\.ts$/i.test(f) && !f.endsWith('.spec.ts'))
  .sort();

if (oauthFiles.length === 0) {
  console.error('✗ oauth-reissue guard: found ZERO *Oauth*.service.ts files — path/glob drift?');
  process.exit(2);
}

const failures = [];
let checked = 0;
let slackChecked = 0;
let reissueSites = 0; // concrete callers of reissueActive across all OAuth files

for (const file of oauthFiles) {
  const raw = readFileSync(join(SERVICES_DIR, file), 'utf8');
  const src = stripComments(raw);

  // Files that never touch secretRefService (e.g. authCodeOauthBase — pure state
  // plumbing) create no OAuth secret, so there is nothing to guard.
  if (!/secretRefService\b/.test(src)) continue;

  const usesCreate = /secretRefService\.create\s*\(/.test(src);
  const usesReissue = /secretRefService\.reissueActive\s*\(/.test(src);
  if (usesReissue) reissueSites++;

  if (/^slackOauth\.service\.ts$/i.test(file)) {
    // Reference-correct exception: create() is allowed, but ONLY inside the
    // markInactive + transaction pattern.
    slackChecked++;
    if (usesCreate && !(/markInactive\s*\(/.test(src) && /dataSource\.transaction\s*\(/.test(src))) {
      failures.push(`${file}: uses secretRefService.create() but is missing the markInactive + dataSource.transaction atomic-rotation pattern that makes it safe.`);
    }
    continue;
  }

  checked++;
  // Core invariant: a non-Slack OAuth callback must NEVER mint its OAuth secret
  // through the plain create() path. (Subclasses that delegate persistence to a
  // *OauthBase — e.g. microsoft/dynamics365/power-bi — legitimately call neither
  // here; the base is scanned in its own iteration and carries reissueActive.)
  if (usesCreate) {
    failures.push(`${file}: uses the plain secretRefService.create() for its OAuth secret — reconnecting the same account collides on UQ_secret_refs_org_name and 500s. Route it through secretRefService.reissueActive() (atomic markInactive+create).`);
  }
}

// Sanity: the helper must actually be wired somewhere — a repo where NO OAuth
// file calls reissueActive means the fix was reverted wholesale.
if (reissueSites === 0) {
  failures.push('no OAuth service calls secretRefService.reissueActive() anywhere — the SVC-BUG-244 fix appears to have been reverted.');
}

if (failures.length > 0) {
  console.error('✗ oauth-reissue guard: FAIL — non-Slack OAuth callback(s) bypass reissueActive():\n');
  for (const f of failures) console.error(`  - ${f}`);
  console.error('\n  Fix: replace secretRefService.create(...) with secretRefService.reissueActive(...) in the OAuth');
  console.error('  callback (see zendeskOauth.service.ts). reissueActive retires any prior active ref for the');
  console.error('  deterministic (org, name) slot and inserts the new one in one transaction. See SVC-BUG-244.');
  process.exit(1);
}

console.log(`✓ oauth-reissue guard: ${checked} non-Slack OAuth service(s) route their OAuth secret through reissueActive(); Slack (${slackChecked}) verified on the markInactive+transaction reference pattern.`);
process.exit(0);
