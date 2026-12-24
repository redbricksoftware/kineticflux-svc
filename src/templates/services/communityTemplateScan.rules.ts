import ipaddr from 'ipaddr.js';
import { isLiteralHostBlocked, isBlockedIp, normalizeNumericHost } from '@kineticflux/shared-dto/network';
import type { TemplateScanFinding } from '@kineticflux/shared-dto/templates/templateScanVerdict';
import type { FlowNode } from '@kineticflux/shared-dto/runs/flow.entity';
import { hideSecretsInValue } from '../../assist/tools/mutation/config-secrets.js';
import { INVISIBLE, looksLikeSecret } from '../../assist/tools/mutation/secret-pattern-detector.js';
import { resolveAllAddresses } from '../../shared/network/fetchPinned.js';
import { MAX_FIELD_LENGTH, MAX_NODE_ID_LENGTH, shorten, TemplateScanFindings } from './templateScanFindings.js';
import { hasKeyWithExpression, UNKNOWN, withoutAddressPlaceholders, withoutValuePlaceholders, wordsAfterPlaceholders } from './templateScanPlaceholders.js';
import { nameLooksLikeSecret, redactName, urlTarget } from './templateScanRedaction.js';

export const SCANNER_VERSION = 1;

/**
 * DNS-resolution SSRF check (spec-2 §12 hardening, Item 2). The literal-only
 * `isPrivateTarget` layer below misses a public DNS name that resolves to a
 * private/metadata IP (classic DNS-rebinding) — this closes that gap for the
 * MODERATION pass. This is a heuristic that routes a suspicious template to
 * human review; it is not the runtime egress guard (the runner's single-
 * resolution IP-pinning `fetchPinned` covers execution-time SSRF).
 *
 * `DNS_LOOKUP_TIMEOUT_MS` mirrors shared-dto's `assertPublicUrl.ts`
 * `DEFAULT_DNS_TIMEOUT_MS` so the two DNS-resolving SSRF gates in this
 * codebase agree on what "a degraded/blackholed resolver" costs a caller.
 */
const DNS_LOOKUP_TIMEOUT_MS = 3000;
/**
 * Bounds the NUMBER of distinct hostnames a single scan will resolve, so a
 * template stuffed with hundreds of distinct hostnames can't stall a publish
 * (each lookup can cost up to DNS_LOOKUP_TIMEOUT_MS). Hostnames beyond the cap
 * are never silently skipped — they surface as a `dns_lookup_budget_exceeded`
 * finding so a human reviewer knows a target went unverified (fail-toward-
 * review, consistent with every other failure mode this scanner has).
 */
export const MAX_DNS_LOOKUPS_PER_SCAN = 20;

// These patterns run synchronously over publisher-controlled text, so each must take
// linear time. One character before the `@` is enough to know that there is an
// address; a `+` there would rescan a long run of letters from every position.
const EMAIL_RE = /[A-Za-z0-9._%+-]@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
// Broadened (Fix wave 1, Minor finding) to also catch multi-segment credential
// param names like `client_secret=`, `x-auth-token=`, `basic_auth=` via an
// optional run of `<segment>_`/`<segment>-` prefixes ahead of the core
// sensitive word. `[a-z0-9]+` and the `[_-]` separator are disjoint character
// classes, so the `(?:...)*` group has no ambiguous split points — no ReDoS
// (verified against a 50k-char adversarial input, 0ms). Every previously
// matched shape (`token=`, `apikey=`, `key=`, etc.) still matches unchanged.
const CRED_QUERY_RE = /[?&](?:[a-z0-9]+[_-])*(api[_-]?key|key|token|access[_-]?token|secret|password|auth)=[^&\s]+/i;
const PRIVATE_HOSTNAME_RE = /^(localhost|.*\.local|.*\.internal|metadata\.google\.internal)$/i;
// SVC-SEC-166: a KF template expression (`{{...}}`) is a reference, not a
// literal. The previous rule early-returned on the mere PRESENCE of one,
// exempting the ENTIRE string — so a secret glued next to a throwaway expression
// (`"{{x}} sk-ant-…"`) skipped every check. We now STRIP the expressions
// (global, empty-`{{}}`-tolerant) and scan the RESIDUAL, so adjacent secrets /
// URL-credentials / private targets / PII are still caught while a
// pure-reference value collapses to whitespace and stays clean.
// An unclosed `{{` is matched too, up to where it fails, and put back by
// `stripTemplateExpressions`: otherwise each `{{` in a run rescans the rest.
const TEMPLATE_EXPR_RE_G = /\{\{[^}]*(\}\})?/g;

const UNKNOWN_RE_G = /\0/g;
/** `{{ 'abc' }}` is the text `abc`, and `{{''}}` none at all: either could cut a secret or a host in two (svc-107-03). */
const LITERAL_RE = /^\s*(?:'([^']*)'|"([^"]*)")\s*$/;

/** The text outside the `{{…}}` expressions, with `UNKNOWN` for each, and what stands within them. */
function splitTemplateExpressions(value: string): { residual: string; expressions: string[] } {
  const expressions: string[] = [];
  const residual = value.replace(TEMPLATE_EXPR_RE_G, (match: string, close: string | undefined) => {
    if (!close) return match;
    const inner = match.slice(2, -2);
    expressions.push(inner);
    const literal = LITERAL_RE.exec(inner);
    return literal ? (literal[1] ?? literal[2]) : UNKNOWN;
  });
  return { residual, expressions };
}

/** Without quotes, brackets and pipes: `x | default('abc')` holds `x`, `default` and `abc`. */
const wordsOf = (expression: string): string[] => expression.split(/[\s'"`()[\]|,]+/).filter(Boolean);

/** Letters of other alphabets that look like those of a key. A person who reads the key corrects them (svc-912-01). */
const LOOK_ALIKES = new Map([...'аеорсухіјѕкһԁνοαρτυΑΒΕΖΗΙΚΜΝΟΡΤΧАВЕКМНОРСТХЅІЈ'].map((letter, i) => [letter, 'aeopcyxijskhdvoaptuABEZHIKMNOPTXABEKMHOPCTXSIJ'[i]]));
const LOOK_ALIKE_RE_G = /[Α-ωЀ-ԯ]/g;

/** Whether a known form of a credential stands anywhere in the text: in a sentence, in code, in JSON (svc-107-03, svc-912-01). */
function holdsKnownSecret(text: string): boolean {
  const latin = text.replace(LOOK_ALIKE_RE_G, (letter) => LOOK_ALIKES.get(letter) ?? letter);
  return hideSecretsInValue(latin, undefined, true) !== latin;
}

const SCHEME_RE = /[a-z][a-z0-9+.-]*$/i;
const LONGEST_SCHEME = 30;
/** Also `http:/host` and `http:\\host`, which every reader of a web address takes for `http://host`. */
const START_OF_URL_RE_G = /:\/\/|(?<=\b(?:https?|wss?|ftp)):(?:\\?\/|\\)+/gi;
const END_OF_URL_RE = /[\s'"`<>|)},;]|$/;

/** `user:password@host:port` of an address. */
const authorityOf = (url: string): string => /^[^:]*:\/\/([^/?#\\]*)/.exec(url)?.[1] ?? '';

const AUTHORITY_RE = /^[^/?#\\]*/;
const START_OF_VALUE_RE = /^[\s\p{Cc}]*(?:(https?|wss?|ftp):[\\/]*|([a-z][a-z0-9+.-]{0,30}):\/\/)/iu;

/**
 * Scheme and host of a text that is an address as a whole, read as a program reads it: it drops tabs and
 * line breaks, needs no slashes, and takes `,` or `|` for a part of the host (svc-1021-01).
 */
function wholeAddress(text: string): string | null {
  const value = text.replace(/[\t\n\r]/g, '');
  const start = START_OF_VALUE_RE.exec(value);
  if (!start) return null;
  const authority = AUTHORITY_RE.exec(value.slice(start[0].length))![0];
  // A list with one address on each line.
  if (authority === '' || /(?:https?|wss?|ftp):$/i.test(authority)) return null;
  const url = `${start[1] ?? start[2]}://${authority}`;
  return authority.includes(UNKNOWN) || parseHostname(url) !== null ? url : null;
}

/** No honest text holds more. The rest is not read, and a person looks at it. */
const MAX_URLS_PER_TEXT = 500;

/** Every address in a text, once each. In JSON and code a slash can be written `\/`. */
function urlsIn(text: string): string[] {
  const urls: string[] = [];
  const starts = [...text.matchAll(START_OF_URL_RE_G)];
  starts.forEach((match, i) => {
    const scheme = SCHEME_RE.exec(text.slice(Math.max(0, match.index - LONGEST_SCHEME), match.index))?.[0];
    const from = match.index + match[0].length;
    // Up to the next one, so that a text of nothing but addresses is read once. One in a query is checked by itself.
    const rest = text.slice(from, starts[i + 1]?.index);
    const cut = END_OF_URL_RE.exec(rest)!.index;
    const end = rest.slice(0, cut).replaceAll('\\/', '/');
    if (!scheme) return;
    if (end) urls.push(`${scheme}://${end}`);
    // `http://example.com|@10.0.0.5/` leads to 10.0.0.5. Only the quote that also stands before the address surely ends it.
    const before = text[match.index - scheme.length - 1];
    const isQuoted = before === rest[cut] && /["'`]/.test(before);
    const authority = AUTHORITY_RE.exec(rest)![0].split(/\s/, 1)[0];
    if (!isQuoted && authority.includes('@', cut)) urls.push(`${scheme}://${authority}`);
  });
  const whole = wholeAddress(text);
  if (whole && !urls.some((url) => authorityOf(url) === authorityOf(whole))) urls.push(whole);
  return [...new Set(urls)];
}

/** Parsed + normalized (lowercased, IPv6-bracket-stripped) hostname, or null for an unparseable URL. */
function parseHostname(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  // Fix wave 1 (Critical finding): `new URL()` leaves IPv6 literals bracketed
  // on `.hostname` (e.g. `http://[::1]/` -> hostname `'[::1]'`), and
  // `ipaddr.isValid('[::1]')` is false — so without stripping the brackets,
  // every IPv6 loopback/link-local/ULA/IPv4-mapped target silently fell
  // through the gate below as "not blocked". Strip brackets before any check,
  // matching the contract documented on shared-dto's own `isLiteralHostBlocked`
  // / `assertPublicUrl.ts`'s `preflight()` ("callers must lowercase + strip
  // IPv6 brackets first").
  let hostname = url.hostname.toLowerCase();
  if (hostname.startsWith('[') && hostname.endsWith(']')) hostname = hostname.slice(1, -1);
  // `localhost.` is `localhost`.
  return hostname.replace(/\.$/, '');
}

/** True when `hostname` is conclusively blocked WITHOUT any DNS lookup (loopback name or literal/numeric-encoded IP). */
function isPrivateTargetLiteral(hostname: string): boolean {
  if (PRIVATE_HOSTNAME_RE.test(hostname)) return true;
  // Reuse the canonical, already-correct shared-dto helper (same one
  // `assertPublicUrlSync` uses) instead of hand-rolling the
  // normalizeNumericHost + ipaddr.isValid + isBlockedIp composition here —
  // removes the drift risk of two copies of that gate diverging.
  return isLiteralHostBlocked(hostname);
}

/**
 * True when `hostname` is a genuine DNS name that needs resolving to classify
 * — i.e. NOT a loopback hostname and NOT already a literal/numeric-encoded IP
 * (both of those are conclusively handled by `isPrivateTargetLiteral` above,
 * whether blocked or clear — resolving them would be pointless, `dns.lookup`
 * on a literal IP just echoes it back).
 */
function isDnsName(hostname: string): boolean {
  if (PRIVATE_HOSTNAME_RE.test(hostname)) return false;
  return !ipaddr.isValid(normalizeNumericHost(hostname));
}

/**
 * Module-global concurrency limiter shared across EVERY concurrent scan()
 * call (security-review Fix 1, push-blocker). `dns.lookup()` has no
 * cancellation mechanism (no AbortSignal support in Node's `dns` module) — a
 * `Promise.race` against a timeout only bounds how long a CALLER waits, it
 * cannot stop the underlying OS-level lookup, which keeps occupying a libuv
 * threadpool slot (shared with bcrypt/argon2 login hashing and the runtime
 * `fetchPinned` SSRF guard) until it completes on its own, however long that
 * takes. Without a cap, one template with MAX_DNS_LOOKUPS_PER_SCAN
 * attacker-controlled slow hostnames, scanned concurrently with other
 * publishes, could orphan dozens of lookups onto that shared pool.
 *
 * Capped at DNS_CONCURRENCY_LIMIT rather than eliminated (the underlying call
 * cannot be aborted); each individual candidate's WAIT is still bounded by
 * DNS_LOOKUP_TIMEOUT_MS via the outer race in `resolveHostnameVerdict`, so
 * slot contention degrades to `dns_unresolvable_target` (fail-toward-review)
 * rather than an unbounded wait — a candidate that cannot acquire a slot (or
 * complete its lookup) within the timeout window is treated as unresolvable
 * even though the real lookup, once it does get a slot, keeps running
 * independently in the background and still releases its slot on settling.
 */
const DNS_CONCURRENCY_LIMIT = 4; // <= default UV_THREADPOOL_SIZE — never size higher; orphaned lookups can outlive their timeout
let dnsSlotsInUse = 0;
const dnsSlotWaiters: Array<() => void> = [];

function acquireDnsSlot(): Promise<() => void> {
  return new Promise((resolve) => {
    const grant = (): void => {
      dnsSlotsInUse++;
      resolve(() => {
        dnsSlotsInUse--;
        const next = dnsSlotWaiters.shift();
        if (next) next();
      });
    };
    if (dnsSlotsInUse < DNS_CONCURRENCY_LIMIT) grant();
    else dnsSlotWaiters.push(grant);
  });
}

/**
 * Resolves a single candidate hostname to a blocked/clean/unresolvable
 * verdict, gated by the module-global concurrency slot above. The ENTIRE
 * operation — time spent waiting for a slot PLUS the actual lookup — is
 * bounded by ONE DNS_LOOKUP_TIMEOUT_MS-wide race, so a candidate stuck behind
 * a deep queue counts that wait against its own per-lookup timeout budget
 * instead of waiting unboundedly for a slot to free up. Never rejects — every
 * failure path (resolution error, timeout, slot starvation) resolves to
 * 'unresolvable' so a caller can safely `Promise.allSettled` a batch of these.
 */
function resolveHostnameVerdict(hostname: string): Promise<'blocked' | 'clean' | 'unresolvable'> {
  const acquireAndResolve = acquireDnsSlot().then((release) =>
    resolveAllAddresses(hostname)
      .then((addresses): 'blocked' | 'clean' => (addresses.some((a) => isBlockedIp(a.address)) ? 'blocked' : 'clean'))
      .catch((): 'unresolvable' => 'unresolvable')
      .finally(release),
  );
  return Promise.race([
    acquireAndResolve,
    new Promise<'unresolvable'>((resolve) => {
      const timer = setTimeout(() => resolve('unresolvable'), DNS_LOOKUP_TIMEOUT_MS);
      timer.unref?.();
    }),
  ]);
}

function hasUserInfo(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.username !== '' || url.password !== '';
  } catch {
    return false;
  }
}

interface DnsCandidate {
  hostname: string;
  target: string;
  nodeId: string;
  field: string;
}

/** `name`: the text is the name of a field, not its value. `about`: it is the template's own name or description, which no step gets to see. */
type TextKind = 'value' | 'name' | 'about';

function checkString(value: string, nodeId: string, field: string, findings: TemplateScanFindings, dnsCandidates: DnsCandidate[], kind: TextKind = 'value'): void {
  // SVC-SEC-166: strip `{{...}}` expressions and scan the RESIDUAL (see
  // TEMPLATE_EXPR_RE_G) — do NOT exempt the whole string on the mere presence of
  // an expression.
  // svc-910-01: an expression can hold content too, as a variable name or a default.
  // Full-width letters and characters that nobody sees are put away first (svc-912-01).
  const { residual, expressions } = splitTemplateExpressions(value.normalize('NFKC').replace(INVISIBLE, ''));
  const written = residual.replace(UNKNOWN_RE_G, ' ');
  const text = withoutValuePlaceholders(written);
  const isKeyAfterPlaceholder = wordsAfterPlaceholders(written).some((word) => holdsKnownSecret(`api_key = ${word}`));
  const words = expressions.flatMap(wordsOf);
  if ((kind !== 'value' ? nameLooksLikeSecret(text) : looksLikeSecret(text)) || words.some(nameLooksLikeSecret) || [text, ...expressions].some(holdsKnownSecret) || hasKeyWithExpression(residual) || isKeyAfterPlaceholder) {
    findings.push({ code: 'secret_shaped_value', nodeId, field, detail: 'Secret-shaped string in template config.' });
  }
  checkUrls(residual, nodeId, field, findings, dnsCandidates, kind === 'about');
  for (const expression of expressions) checkUrls(expression, nodeId, field, findings, dnsCandidates);
  if (EMAIL_RE.test(text)) {
    findings.push({ code: 'pii_email', nodeId, field, detail: 'Email address in a default value.' });
  }
}

/** Checks every address in `text`, wherever it stands (svc-107-03). A finding names only its target (svc-910-02). */
function checkUrls(value: string, nodeId: string, field: string, findings: TemplateScanFindings, dnsCandidates: DnsCandidate[], isForPeople = false): void {
  const text = withoutAddressPlaceholders(value, isForPeople);
  const urls = urlsIn(text);
  if (urls.length === 0) return;
  const holdsUser = (url: string): boolean => !authorityOf(url).includes(UNKNOWN) && hasUserInfo(url.replace(UNKNOWN_RE_G, ' '));
  if (CRED_QUERY_RE.test(value.replace(UNKNOWN_RE_G, ' ')) || urls.slice(0, MAX_URLS_PER_TEXT).some(holdsUser)) {
    findings.push({ code: 'credential_in_url', nodeId, field, detail: 'Credential embedded in URL.' });
  }
  if (urls.length > MAX_URLS_PER_TEXT) findings.push({ code: 'unverified_target', nodeId, field, detail: `Too many addresses in one text: only the first ${MAX_URLS_PER_TEXT} were checked` });
  for (const url of urls.slice(0, MAX_URLS_PER_TEXT)) checkTarget(url, nodeId, field, findings, dnsCandidates);
}

function checkTarget(url: string, nodeId: string, field: string, findings: TemplateScanFindings, dnsCandidates: DnsCandidate[]): void {
  const start = url.slice(0, url.indexOf('://') + 3);
  const authority = authorityOf(url);
  if (authority === '') return;
  if (authority.includes(UNKNOWN)) {
    // The host is made when the flow runs. What is written of it can be private all the same.
    const written = start + authority.slice(authority.lastIndexOf('@') + 1).replace(UNKNOWN_RE_G, '');
    const hostname = parseHostname(written);
    if (hostname && isPrivateTargetLiteral(hostname)) findings.push({ code: 'private_target', nodeId, field, detail: `Private/metadata network target: ${urlTarget(written)}` });
    return;
  }
  const target = url.replace(UNKNOWN_RE_G, ' ');
  // The end of a sentence, or of a link in Markdown, is no part of the host.
  const hostname = parseHostname(target) ?? parseHostname(start + authority.replace(/[\].:!*_]{1,9}$/, ''));
  if (hostname === null) {
    findings.push({ code: 'unverified_target', nodeId, field, detail: `Network target that could not be read: ${urlTarget(target)}` });
  } else if (isPrivateTargetLiteral(hostname)) {
    findings.push({ code: 'private_target', nodeId, field, detail: `Private/metadata network target: ${urlTarget(target)}` });
  } else if (hostname !== '' && isDnsName(hostname)) {
    // Deferred to the async DNS-resolution phase below — resolving here
    // would force every recursive `walk` call to be async for no benefit;
    // collecting candidates keeps the (hot, synchronous) tree walk cheap.
    dnsCandidates.push({ hostname, target: urlTarget(target), nodeId, field });
  }
}

/**
 * Recursively scan every string leaf and every key reachable from `value`, tracking a dotted
 * `path` for finding attribution.
 *
 * SVC-SEC-167: EVERY publisher-controlled key is walked — the old
 * MANIFEST_PROSE_KEYS skip has been removed. That skip encoded a false
 * langflow-nesting assumption (that a field named `title`/`description` is an
 * OBJECT whose prose sub-keys should be suppressed); on the real FLAT node shape,
 * `node.data.title` / `node.data.description` are user-supplied STRING values
 * (real components ship `title`/`description` field names), so the skip silently
 * hid genuine user config from the secret/URL/PII rules. Flat graphs carry no
 * embedded developer-authored manifest prose, so dropping the skip adds no false
 * positives while restoring coverage.
 *
 * `path` is shortened on every level: it repeats publisher-controlled names for
 * each value below them. A secret in a name is redacted before that.
 */
function walk(value: unknown, nodeId: string, path: string, findings: TemplateScanFindings, dnsCandidates: DnsCandidate[], depth = 0): void {
  if (value == null) return;
  if (depth > 32) {
    // SVC-SEC-169: the depth cap previously returned SILENTLY — a secret (or
    // private target) buried below the cap was neither scanned NOR flagged, a
    // fail-SILENT-OPEN hole an adversary could exploit with deep nesting. Emit a
    // review-routing finding so a human inspects the truncated subtree instead of
    // it reaching LIVE unseen (fail-toward-review, consistent with every other
    // failure mode this scanner has).
    findings.push({ code: 'scan_depth_exceeded', nodeId, field: path, detail: 'Template nesting exceeded scan depth — subtree not fully scanned; routed to human review.' });
    return;
  }
  if (typeof value === 'string') {
    checkString(value, nodeId, path, findings, dnsCandidates);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) walk(value[i], nodeId, shorten(`${path}[${i}]`, MAX_FIELD_LENGTH), findings, dnsCandidates, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      const name = redactName(key);
      const field = shorten(path ? `${path}.${name}` : name, MAX_FIELD_LENGTH);
      checkString(key, nodeId, field, findings, dnsCandidates, 'name');
      walk(inner, nodeId, field, findings, dnsCandidates, depth + 1);
    }
  }
}

/**
 * Async second pass: resolves every DISTINCT hostname collected during the
 * (synchronous) tree walk exactly once — a template referencing the same host
 * from many fields costs one lookup, not N — checks every resolved address
 * against the shared `isBlockedIp` contract, and appends a finding for every
 * occurrence of a hostname that turns out blocked or unresolvable. Bounded by
 * MAX_DNS_LOOKUPS_PER_SCAN; hostnames beyond the cap are flagged as
 * unverified rather than silently skipped (fail-toward-review).
 */
async function checkDnsCandidates(dnsCandidates: DnsCandidate[], findings: TemplateScanFindings): Promise<void> {
  const uniqueHostnames = [...new Set(dnsCandidates.map((c) => c.hostname))];
  const withinBudget = uniqueHostnames.slice(0, MAX_DNS_LOOKUPS_PER_SCAN);
  const overBudget = new Set(uniqueHostnames.slice(MAX_DNS_LOOKUPS_PER_SCAN));

  // Fix 1 (security review, push-blocker): launch every within-budget lookup
  // CONCURRENTLY (bounded by the module-global DNS_CONCURRENCY_LIMIT slot
  // pool inside resolveHostnameVerdict, not by this loop) instead of a serial
  // await-per-hostname loop — collapses worst-case scan wall-clock from
  // N * DNS_LOOKUP_TIMEOUT_MS down to ~DNS_LOOKUP_TIMEOUT_MS regardless of N.
  // allSettled (not all) because resolveHostnameVerdict is designed to never
  // reject, but this is a defensive backstop: an unexpected rejection still
  // fails a single hostname toward review instead of crashing the whole scan.
  const results = await Promise.allSettled(withinBudget.map((hostname) => resolveHostnameVerdict(hostname)));
  const verdicts = new Map<string, 'blocked' | 'clean' | 'unresolvable'>();
  withinBudget.forEach((hostname, i) => {
    const r = results[i];
    verdicts.set(hostname, r.status === 'fulfilled' ? r.value : 'unresolvable');
  });

  for (const candidate of dnsCandidates) {
    if (overBudget.has(candidate.hostname)) {
      findings.push({
        code: 'dns_lookup_budget_exceeded',
        nodeId: candidate.nodeId,
        field: candidate.field,
        detail: `Too many distinct external hosts in this template to fully verify — target not checked: ${candidate.target}`,
      });
      continue;
    }
    const verdict = verdicts.get(candidate.hostname);
    if (verdict === 'blocked') {
      findings.push({
        code: 'private_target',
        nodeId: candidate.nodeId,
        field: candidate.field,
        detail: `Private/metadata network target (resolved via DNS): ${candidate.target}`,
      });
    } else if (verdict === 'unresolvable') {
      findings.push({
        code: 'dns_unresolvable_target',
        nodeId: candidate.nodeId,
        field: candidate.field,
        detail: `DNS resolution failed or timed out for a network target — routed to human review: ${candidate.target}`,
      });
    }
  }
}

const UUIDS = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi;

/** The id for the findings: the publisher chooses it, so it can hold a secret or be very long. */
function shownId(id: unknown): string {
  return shorten(redactName(String(id)), MAX_NODE_ID_LENGTH);
}

/**
 * True when the id is the one the canvas makes for exactly this edge (xyflow's `getEdgeId`).
 * Made of two UUIDs, it has as much entropy as a key (svc-107-01).
 */
function hasCanvasId(edge: unknown): edge is { id: string } {
  if (typeof edge !== 'object' || edge === null) return false;
  const { id, source, sourceHandle, target, targetHandle } = edge as Record<string, unknown>;
  const isHandle = (handle: unknown): handle is string | null | undefined => handle == null || typeof handle === 'string';
  if (typeof source !== 'string' || typeof target !== 'string' || !isHandle(sourceHandle) || !isHandle(targetHandle)) return false;
  return id === `xy-edge__${source}${sourceHandle || ''}-${target}${targetHandle || ''}`;
}

/**
 * Deterministic pass of the community-template scan (spec §4.2): secret-shaped
 * strings, credentials in URLs, private-IP/metadata targets (including a
 * public DNS name that RESOLVES to one — spec-2 §12 hardening, Item 2), and
 * email PII ANYWHERE in the (already-blanked) graph JSON — every node (field
 * values, the node label, and any other publisher-controlled key) and every
 * edge, and the template's own name and description. The keys themselves are
 * scanned like values (svc-910-01). SVC-SEC-166: `{{...}}` expressions are stripped and the RESIDUAL scanned
 * (no whole-string exemption). SVC-SEC-167: no key is skipped (the old
 * manifest-prose skip was wrong for the flat node shape). SVC-SEC-169: a subtree
 * beyond the depth cap yields a `scan_depth_exceeded` finding rather than
 * silently truncating. Widened from the original template[field].value-only pass
 * (spec-2 §12 hardening: secrets hidden in a node label, a field's non-`value`
 * sub-key, or an edge were previously invisible to the deterministic pass).
 *
 * Async because the DNS-resolution layer is: the synchronous tree walk
 * collects candidate hostnames, then `checkDnsCandidates` resolves them.
 */
export async function runDeterministicScan(nodes: FlowNode[], edges: unknown[] = [], metadata: { name: string; description: string | null } | null = null): Promise<TemplateScanFinding[]> {
  const findings = new TemplateScanFindings();
  const dnsCandidates: DnsCandidate[] = [];
  for (const node of nodes as Array<{ id?: string }>) {
    walk(node, shownId(node?.id ?? 'unknown'), '', findings, dnsCandidates);
  }
  for (const edge of edges as Array<{ id?: string }>) {
    // Only the UUIDs are left out: a secret can be split between a node id and a handle.
    const scanned = hasCanvasId(edge) ? { ...edge, id: edge.id.replace(UUIDS, '') } : edge;
    walk(scanned, edge?.id ? `edge:${shownId(edge.id)}` : 'edge', '', findings, dnsCandidates);
  }
  for (const field of ['name', 'description'] as const) checkString(metadata?.[field] ?? '', 'template', field, findings, dnsCandidates, 'about');
  await checkDnsCandidates(dnsCandidates, findings);
  return findings.toArray();
}
