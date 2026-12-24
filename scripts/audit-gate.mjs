#!/usr/bin/env node
// CI-agnostic prod-dependency audit gate. Fails on any HIGH/CRITICAL advisory
// in the production dependency tree EXCEPT those explicitly allowlisted below.
//
// Run: node scripts/audit-gate.mjs   (or `npm run audit:gate`)
//
// Allowlist entries are accepted-risk residuals. Each MUST carry a reason and an
// owner-reviewed expiry intent. Re-evaluate whenever the upstream fix lands.

import { execSync } from 'node:child_process';

/** GHSA advisory IDs we have explicitly accepted (see docs/security-audit). */
const ALLOWLIST = new Set([
  // thrift <0.0.0 via @databricks/sql, which pins thrift ^0.16.0. The patched
  // thrift (0.23.0) is outside that range; forcing it risks an untestable
  // driver break. Thrift transport only ever talks to the trusted Databricks
  // endpoint configured by the org, not attacker-controlled input.
  'GHSA-r67j-r569-jrwp', // thrift uncontrolled recursion
  'GHSA-526f-jxpj-jmg2', // thrift path traversal / request+response splitting
  // domutils <=4.0.2, accepted by the owner on 2026-12-24. It comes in by two ways: html-to-text of
  // the runner, which only takes the parser and serializer, and mjml, which runs at build time
  // on our own mail templates (src/mail/scripts/compile-mjml.js). Neither reads untrusted HTML with
  // the functions named below. Remove these when both take the fixed major.
  'GHSA-42h4-gpjh-8xhf', // domutils removeSubsets, CPU
  'GHSA-qx47-vpjg-465w', // domutils find and findAll, CPU
  'GHSA-f3vc-4w2g-4762', // domutils text extraction, call stack
  'GHSA-5pwf-qwq7-cwxj', // domutils findOne, existsOne and getElementById, call stack
  'GHSA-pvqx-4ghw-x6gp', // domutils comparing positions, CPU
  'GHSA-67qx-9g9r-35qr', // domutils getFeed, memory
]);

const SEVERITIES = new Set(['high', 'critical']);

let raw;
try {
  raw = execSync('npm audit --omit=dev --json', { encoding: 'utf8' });
} catch (e) {
  // npm audit exits non-zero when vulnerabilities exist; stdout still holds JSON.
  raw = e.stdout?.toString() ?? '';
}

let report;
try {
  report = JSON.parse(raw);
} catch {
  console.error('audit-gate: could not parse `npm audit --json` output');
  process.exit(2);
}

// Without a network or a registry npm prints a report too, with `error` and no list. That is no PASS.
const vulns = report?.vulnerabilities;
if (report?.error || typeof vulns !== 'object' || vulns === null) {
  console.error(`audit-gate: npm audit failed, so nothing is known: ${report?.message || JSON.stringify(report?.error ?? report)}`);
  process.exit(2);
}
const ghsaOf = (url) => (typeof url === 'string' ? url.split('/').pop() : undefined);

const blocking = [];
for (const [name, info] of Object.entries(vulns)) {
  if (!SEVERITIES.has(info.severity)) continue;
  const ids = (info.via ?? []).filter((v) => typeof v === 'object' && v.url).map((v) => ghsaOf(v.url));
  // A package is allowlisted only if EVERY one of its direct advisory IDs is
  // allowlisted. An advisory with no GHSA id (pure transitive `->dep`) is not
  // itself blocking — it is covered when we reach the named source package.
  const directIds = ids.filter(Boolean);
  if (directIds.length > 0 && directIds.every((id) => ALLOWLIST.has(id))) continue;
  if (directIds.length === 0) continue; // transitive-only edge; source pkg handled separately
  blocking.push({ name, severity: info.severity, ids: directIds });
}

if (blocking.length === 0) {
  console.log('audit-gate: PASS — no un-allowlisted high/critical prod advisories');
  process.exit(0);
}

console.error('audit-gate: FAIL — un-allowlisted high/critical prod advisories:');
for (const b of blocking) {
  console.error(`  [${b.severity.toUpperCase()}] ${b.name}  (${b.ids.join(', ')})`);
}
process.exit(1);
