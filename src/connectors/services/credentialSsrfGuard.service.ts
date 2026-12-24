import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { resolveSrv } from 'node:dns/promises';
import { assertPublicUrlAsync, assertPublicUrlSync } from '@kineticflux/shared-dto/network';
import { isDeployedEnv } from '../../shared/config/isDeployedEnv.js';
import { isDnsUnavailable } from '../../shared/network/dnsUnavailable.js';

/**
 * Machine-readable discriminator on every ssrf-constraint rejection this guard
 * throws. Callers (and the UI) key off the code rather than the message string.
 *
 * Carried by the malformed-URL rejection below as well as the blocked-host one.
 * That is deliberate: the runner maps this code to
 * `ConnectorHostNotAllowedError` (`runner/src/shared/connectorHostNotAllowedError.ts`,
 * `retryable: false`), and a syntactically invalid saved URL is exactly as
 * permanent a misconfiguration as a private-resolving one. Only the MESSAGE
 * differs, because only the message is read by a human.
 */
export const CONNECTOR_HOST_NOT_ALLOWED = 'CONNECTOR_HOST_NOT_ALLOWED';

/**
 * Machine-readable discriminator for a tenant-supplied label that is
 * interpolated into a fixed vendor hostname and does not have the shape of a
 * single DNS label / storage-account name. Distinct from
 * CONNECTOR_HOST_NOT_ALLOWED because the fault is the field's FORMAT, not the
 * target's address — the UI can tell the user to fix the value they typed.
 */
export const INVALID_CONNECTOR_HOST_LABEL = 'INVALID_CONNECTOR_HOST_LABEL';

/**
 * Machine-readable discriminator for a Datadog `site` value that is not one of
 * the domains Datadog actually operates. Distinct from CONNECTOR_HOST_NOT_ALLOWED
 * because the fault is that the tenant typed a site outside the closed allowlist,
 * not that the target resolves private — the UI can tell the user to pick a real
 * Datadog site.
 */
export const INVALID_DATADOG_SITE = 'INVALID_DATADOG_SITE';

/**
 * The single user-facing message for an ssrf-constraint rejection. Says what was
 * actually wrong (the target host) instead of implicating the credential values.
 */
const HOST_NOT_ALLOWED_MESSAGE = 'host not allowed (resolves to private/loopback/metadata address)';

/** Discriminator of the 503 for a host that DNS could not say anything about just now. */
export const CONNECTOR_DNS_UNAVAILABLE = 'CONNECTOR_DNS_UNAVAILABLE';
export const DNS_UNAVAILABLE_MESSAGE = 'The address could not be looked up just now. Try again in a moment.';

/**
 * User-facing message for a target that failed to PARSE, before any DNS query
 * was issued. Kept separate from HOST_NOT_ALLOWED_MESSAGE because collapsing the
 * two told a user with a typo'd URL that their network was at fault.
 *
 * Splitting it costs nothing in oracle terms: a parse failure is decided
 * entirely by the string the caller supplied, so the answer carries no
 * information the caller did not already have. Every DNS-LEVEL outcome —
 * blocked address, nonexistent host, resolver timeout — deliberately stays
 * collapsed into HOST_NOT_ALLOWED_MESSAGE so the guard cannot be used to
 * enumerate internal DNS.
 */
const NOT_A_VALID_URL_MESSAGE = 'not a valid URL';

/**
 * A single DNS label (RFC 1123): starts and ends alphanumeric, hyphens allowed
 * in between, max 63 chars. Rejects dots, slashes, `#`, `?`, `:`, `@` and
 * whitespace — the characters that turn `${label}.vendor.com` from a trust
 * anchor into a host-injection primitive.
 *
 * Byte-identical to runner's `SUBDOMAIN_RE` (`src/connectors/_http.ts`, used by
 * `assertConnectorSubdomain`) and to the zendesk DTO's `@Matches`. The three
 * must agree exactly: a stricter svc rule rejects credentials the runner would
 * have accepted, a looser one leaves the gap this check exists to close.
 */
const CONNECTOR_SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/**
 * Azure Storage account naming rule: 3-24 characters, lowercase letters and
 * digits only. Byte-identical to runner's `AZURE_ACCOUNT_NAME_RE`
 * (`src/connectors/azure-blob/_shared.ts`) and `AzureBlobCredentialsDTO`'s
 * `@Matches`. Stricter than a DNS label on purpose — hyphens and uppercase are
 * valid DNS but invalid account names, and the Azure SDK offers no `lookup` hook
 * to pin, so this format anchor is the only dial-time protection there is.
 */
const AZURE_ACCOUNT_NAME_RE = /^[a-z0-9]{3,24}$/;

/**
 * The Datadog `site` values Datadog actually operates. `site` is a full domain
 * (e.g. `datadoghq.com`), not a bare DNS label, so the constructed-host label
 * check does not apply — the runner gates it on this CLOSED allowlist and then
 * dials `https://api.${site}`.
 *
 * All sites of https://docs.datadoghq.com/getting_started/site/, as in the runner's `DATADOG_ALLOWED_SITES`
 * (`src/connectors/datadog/_shared.ts`, used by `assertDatadogSite`). The two
 * must agree exactly: a stricter svc set rejects a site the runner would dial, a
 * looser one leaves the host-injection gap this allowlist exists to close.
 */
const DATADOG_ALLOWED_SITES = new Set(['datadoghq.com', 'datadoghq.eu', 'us3.datadoghq.com', 'us5.datadoghq.com', 'ap1.datadoghq.com', 'ap2.datadoghq.com', 'uk1.datadoghq.com', 'ddog-gov.com', 'us2.ddog-gov.com']);

/**
 * True when `err` is shared-dto's PRE-DNS "the string does not parse as a URL"
 * failure, as opposed to any of its post-parse rejections (disallowed scheme,
 * embedded userinfo, loopback name, blocked address, unresolvable host).
 *
 * shared-dto's `assertPublicUrl*` throws a bare `Error` with no type, code or
 * marker to branch on (see `shared-dto/src/network/assertPublicUrl.ts`), so
 * matching the message is the only discriminator available. That is a fragile
 * coupling, and it is pinned by a contract test that runs the REAL shared-dto
 * function and asserts both message shapes
 * (`credentialSsrfGuard.realResolver.spec.ts`, "shared-dto distinguishes the two
 * failures by message"). If shared-dto ever rewords either string, that test
 * fails rather than this guard silently reverting to one message for everything.
 *
 * Exported so `connectorRegistry.service.ts`'s adapter-level gate splits the two
 * failures the same way (CONNREG-1-4) off the SAME message coupling — a second
 * hand-written copy of this string match is exactly what the contract test above
 * would NOT protect.
 */
export function isMalformedUrlError(err: unknown, field: string): boolean {
  return err instanceof Error && err.message === `${field}: not a valid URL`;
}

/**
 * Machine-readable discriminator for a Google service-account blob whose `type`
 * is not `service_account`. Distinct from CONNECTOR_HOST_NOT_ALLOWED because the
 * fault is the credential SHAPE, not a blocked target — the UI can tell the user
 * to download the right key file rather than to fix their network.
 */
export const INVALID_GOOGLE_SERVICE_ACCOUNT = 'INVALID_GOOGLE_SERVICE_ACCOUNT';

/** The only `type` a GCP-issued service-account key file ever carries. */
const GOOGLE_SERVICE_ACCOUNT_TYPE = 'service_account';

/** Vendors whose credential schema carries a raw `serviceAccountJson` blob. */
const GOOGLE_SERVICE_ACCOUNT_VENDORS = new Set(['bigquery', 'gcs', 'pubsub', 'vertex-ai']);

/**
 * Describe an untrusted `type` for an error message without echoing it: capped
 * at 40 chars and stripped to [A-Za-z0-9_-] so a crafted value cannot inject
 * markup or newlines into logs and error bodies. Byte-compatible with runner's
 * `describeType` (src/shared/googleServiceAccount.ts).
 */
function describeType(value: unknown): string {
  if (value === undefined || value === null) return 'no "type" field';
  if (typeof value !== 'string') return `a ${typeof value}`;
  const safe = value.slice(0, 40).replace(/[^A-Za-z0-9_-]/g, '');
  return safe.length > 0 ? `"${safe}"` : 'an unrecognized value';
}

/**
 * Extract the bare host from a `host:port` authority token (or a bracketed IPv6
 * literal like `[::1]:27017`). Returns null for an empty token. The bracketed
 * form is preserved for IPv6 so `https://${host}` stays a valid URL downstream.
 */
export function parseHostPort(hostPort: string): string | null {
  const trimmed = hostPort.trim();
  if (!trimmed) return null;
  const v6 = /^\[([^\]]+)\]/.exec(trimmed);
  if (v6) return `[${v6[1]}]`;
  const idx = trimmed.lastIndexOf(':');
  return idx > 0 ? trimmed.slice(0, idx) : trimmed;
}

/**
 * Extract the host(s) from a MongoDB connection string. Supports `mongodb://` (with
 * an optional `user:pass@` prefix and a comma-separated replica-set host list) and
 * `mongodb+srv://` (single host). Returns [] when the string is not a MongoDB URI.
 *
 * Userinfo is stripped via the LAST `@` in the authority — a host cannot contain `@`,
 * so everything up to and including the final `@` is user:pass. This matches WHATWG URL
 * parsing, the MongoDB driver, and the runner's parser; a naive "up to the first `@`"
 * approach is bypassable (`mongodb://decoy@public.host:27017@10.0.0.1/` would otherwise
 * resolve to `public.host` while the driver connects to `10.0.0.1`).
 */
export function parseMongoConnectionHosts(connectionString: string): string[] {
  const match = /^mongodb(?:\+srv)?:\/\/([^/?]+)/i.exec(connectionString);
  if (!match) return [];
  const authority = match[1];
  const lastAt = authority.lastIndexOf('@');
  const hostList = lastAt >= 0 ? authority.slice(lastAt + 1) : authority;
  return hostList
    .split(',')
    .map((hostPort) => parseHostPort(hostPort))
    .filter((host): host is string => host !== null && host.length > 0);
}

/**
 * ACCEPTED RISK — what this guard does and does NOT close (SVC-SEC-136).
 *
 * Every check in this service is a RESOLVE-AND-CHECK performed by svc. svc does
 * not open the connection: it hands the credential envelope — carrying the
 * HOSTNAME, never a pinned IP — to the runner, which resolves again and dials.
 * Between svc's resolution and the runner's there is a window in which an
 * attacker who controls the DNS for their own connector host can flip the answer
 * to an internal address. This guard therefore CANNOT close DNS rebinding on its
 * own, and earlier wording here that claimed it did ("DNS-resolving (closes the
 * DNS-rebinding hole)") was wrong: that claim is true of `fetchPinned`, which svc
 * uses for calls svc ITSELF makes, and was copied to a guard whose target is
 * dialled by a different process.
 *
 * What this guard IS worth: it rejects the overwhelmingly common cases (a host
 * that is statically private/loopback/metadata, or whose DNS simply resolves
 * there) at save AND at every resolution, cheaply and with a clear user-facing
 * error. CONNSAVE-SSRF T8 made private-IP hosts persist at save, so this re-runs
 * per resolution rather than once.
 *
 * WHY THE RESIDUAL IS NARROW IN PRACTICE (verified against runner @ b40925b2,
 * the SHA svc pins): the runner pins at dial time on every transport whose target
 * an operator can supply, so rebinding is closed there, not here —
 *   - all HTTP connectors via `connectorFetch` -> `resolveAndValidatePinnedTarget`
 *     + `buildPinnedAgent` + `pinnedFetch` (re-validates on every redirect hop);
 *   - kafka, mongodb, rabbitmq, redis-streams, sftp, and the mysql/mssql/postgres/
 *     smtp credential-test paths substitute a validated IP at construction
 *     (`resolveAndValidatePinnedHost`); ldap pins the same way but via
 *     `resolveAndValidatePinnedTarget`, rewriting its URL host to the IP literal;
 *   - the AWS-SDK surfaces (sqs, s3, databricks) intercept the resolver instead,
 *     which re-validates on every connection a cached client opens.
 * The runner's `pinnedHost.ts` header carries the authoritative per-driver table —
 * read it there rather than duplicating it here.
 *
 * The two gaps this note used to name are BOTH now consumed by the pin bump to
 * b40925b2: SFTP's connect path (RUN-SEC-060, runner 14807cf5) no longer hands
 * ssh2 a hostname, and mongodb's `_testCredentials` TCP probe (RUN-SEC-073,
 * runner 9d714d61) now dials the validated addresses. The mongodb probe was the
 * more urgent of the two because it runs INSIDE svc's own process on a "Test
 * connection" click — a rebind there reached svc's Vault and metadata endpoint,
 * not a worker's network. SFTP additionally requires a pinned SSH host-key
 * fingerprint in production, so it was defended twice over even before the pin.
 *
 * WHAT IS ACTUALLY LEFT is a discipline hazard, not a specific transport: there
 * is no choke point, so each new driver-backed connector must add its own pin,
 * and nothing fails closed to remind the author. Until that pin exists, THIS
 * guard is the only thing in front of the new transport — which is the standing
 * reason to keep it, independent of its rebinding limitation. A pin can also
 * only ever be added runner-side: pinning an IP into the credential envelope
 * would change the svc<->runner contract for no benefit, since the runner can
 * resolve-and-pin in one step at the moment it dials, which beats trusting an IP
 * svc resolved earlier.
 *
 * FUNCTIONAL SIDE EFFECT, svc-visible: the mongodb probe fails closed on
 * `mongodb+srv://`. An Atlas seed publishes SRV/TXT but no A/AAAA, so pinned
 * resolution cannot resolve it and "Test connection" returns not-reachable for
 * credentials that are in fact valid. Pre-existing (the probe never handled
 * +srv), documented at the runner call site, and fixing it needs the SRV
 * resolver extracted to a driver-free module — an architecture call, not a
 * security one.
 */
@Injectable()
export class CredentialSsrfGuardService {
  private readonly logger = new Logger(CredentialSsrfGuardService.name);

  /**
   * The one place an ssrf-constraint rejection is built. Every public guard
   * returns THIS exception, so `message` / `code` / `errors[0]` cannot drift
   * apart between the host-field and url-field entry points the way they had
   * (`host must not BE a…` vs `${field} must not RESOLVE TO a…`).
   */
  private hostNotAllowed(property: string): BadRequestException {
    return new BadRequestException({
      message: HOST_NOT_ALLOWED_MESSAGE,
      code: CONNECTOR_HOST_NOT_ALLOWED,
      errors: [
        {
          property,
          constraints: { ssrf: `${property} must not resolve to a loopback / private / link-local / metadata address` },
        },
      ],
    });
  }

  /** DNS gave no answer, which says nothing about the host: a run tries again, a person can too (svc-1007-03). */
  private dnsUnavailable(property: string): ServiceUnavailableException {
    this.logger.warn(`${property}: DNS did not answer; the target was not checked and not used`);
    return new ServiceUnavailableException({ message: DNS_UNAVAILABLE_MESSAGE, code: CONNECTOR_DNS_UNAVAILABLE, errors: [{ property, constraints: { dns: `${property} could not be looked up` } }] });
  }

  /** Sibling of `hostNotAllowed` for the pre-DNS parse failure — see NOT_A_VALID_URL_MESSAGE. */
  private notAValidUrl(property: string): BadRequestException {
    return new BadRequestException({
      message: NOT_A_VALID_URL_MESSAGE,
      code: CONNECTOR_HOST_NOT_ALLOWED,
      errors: [
        {
          property,
          constraints: { url: `${property} must be a valid http(s) URL` },
        },
      ],
    });
  }

  /**
   * Whether there is a string to check. A missing value is the schema validator's
   * business. A value of any other type is refused: the client library behind it
   * may accept one (the AWS SDK takes an endpoint object, kafkajs a broker array)
   * and dial a target nobody checked. (svc-007-01)
   */
  private isPresent(value: unknown, property: string): value is string {
    if (value === undefined || value === null || value === '') return false;
    if (typeof value === 'string') return true;
    throw new BadRequestException({
      message: `${property} must be a string`,
      code: CONNECTOR_HOST_NOT_ALLOWED,
      errors: [{ property, constraints: { isString: `${property} must be a string` } }],
    });
  }

  /**
   * The shared body of all three public guards below. Resolves `rawUrl` through
   * `assertPublicUrlAsync` and converts its untyped `Error` into this service's
   * structured rejection, reported against `field`.
   *
   * `field` is both what shared-dto prefixes onto its error message and what this
   * service reports as `errors[0].property`, so it has to be the same string in
   * both roles — that is what lets `isMalformedUrlError` match reliably.
   *
   * Callers are responsible for the `isDeployedEnv()` gate and for building
   * `rawUrl` (bare hosts are wrapped as `https://${host}`) — everything after
   * that is identical, which is why it lives here exactly once.
   */
  private async assertPublicTarget(rawUrl: string, field: string): Promise<void> {
    try {
      await assertPublicUrlAsync(rawUrl, field);
    } catch (err) {
      if (isMalformedUrlError(err, field)) throw this.notAValidUrl(field);
      // The refusal has one text for all reasons; only its cause tells them apart, and that is for us.
      if (isDnsUnavailable(err)) throw this.dnsUnavailable(field);
      if (err instanceof Error && err.cause !== undefined) this.logger.warn(`${field}: refused, the name does not exist`);
      throw this.hostNotAllowed(field);
    }
  }

  /**
   * DNS-resolving SSRF guard for SFTP `host`. Shared by `validateCredsShape`
   * (full credsJson) and `validateMetadataPatch` (fast-path partial patch) so
   * both code paths enforce the same gate.
   *
   * Uses `assertPublicUrlAsync` from `@kineticflux/shared-dto/network` —
   * DNS-resolving, enforced in deployed envs (isDeployedEnv); dev/test relaxed
   * (CONNSAVE-SSRF D3). Replaces the legacy prod-only inline blocklist (sec G6).
   * Does NOT close DNS rebinding by itself — see the class-level ACCEPTED RISK
   * note above. Since the pin bump to runner b40925b2, SFTP's connect path IS
   * pinned runner-side (RUN-SEC-060), so this is early rejection with a clear
   * error rather than the last line of defence it once was.
   *
   * Kept as its own public signature (rather than folded into
   * `enforceHostSsrfGuard`) because call sites elsewhere depend on it; the two
   * now differ only in whether they take a vendor label.
   */
  async enforceSftpHostSsrfGuard(host: unknown): Promise<void> {
    // CONNSAVE-SSRF D3: SSRF enforcement is an egress-time control for DEPLOYED
    // envs. In dev/test (explicit NODE_ENV allowlist — isDeployedEnv, SVC-SEC-009)
    // localhost/LAN connector targets are legitimate local integrations.
    if (!isDeployedEnv()) return;
    if (host !== '' && !this.isPresent(host, 'host')) return;
    await this.assertPublicTarget(`https://${host}`, 'host');
  }

  /**
   * DNS-resolving SSRF guard for host-bearing connector credentials. Applied to
   * SFTP, Redis, RabbitMQ, Postgres, MySQL, MSSQL.
   *
   * Uses `assertPublicUrlAsync` from `@kineticflux/shared-dto/network` —
   * DNS-resolving, enforced in deployed envs (isDeployedEnv); dev/test relaxed
   * (CONNSAVE-SSRF D3). Replaces the legacy prod-only `isBlockedSsrfHostname`
   * (sec G6). Does NOT close DNS rebinding by itself — the runner opens these
   * sockets, not svc; see the class-level ACCEPTED RISK note above.
   *
   * `_vendorLabel` no longer reaches the user-facing message (it named the wrong
   * culprit — the credentials — for a blocked host). The parameter is retained,
   * underscore-marked as intentionally unused, so the ~40 dispatch sites below
   * keep naming the vendor they guard.
   */
  async enforceHostSsrfGuard(host: unknown, _vendorLabel: string): Promise<void> {
    // CONNSAVE-SSRF D3: SSRF enforcement is an egress-time control for DEPLOYED
    // envs. In dev/test (explicit NODE_ENV allowlist — isDeployedEnv, SVC-SEC-009)
    // localhost/LAN connector targets are legitimate local integrations.
    if (!isDeployedEnv()) return;
    if (host !== '' && !this.isPresent(host, 'host')) return;
    await this.assertPublicTarget(`https://${host}`, 'host');
  }

  /**
   * Guard a vendor host built by interpolating a tenant-supplied label into a
   * FIXED vendor suffix — `${subdomain}.freshdesk.com`, `${instance}.service-now.com`,
   * `${accountName}.blob.core.windows.net`, and so on.
   *
   * The label's FORMAT is checked before the host is built, because the
   * interpolation is a host-injection primitive until it is: `new URL` reads
   * `https://evil.example.com#.freshdesk.com` as host `evil.example.com` with the
   * vendor suffix demoted to a fragment, so the DNS check would validate a host
   * nobody dials while the raw label travels on to the runner in the credential
   * envelope. `/`, `?`, `:` and `@` break out the same way. This is the class the
   * onelogin arm below documents as its P1 (onelogin-secrev) and that runner
   * closed for every one of these vendors with `assertConnectorSubdomain` /
   * `assertAzureAccountName` — svc mirrors it so the two layers cannot diverge.
   *
   * Reads exactly ONE key, preserving the one-key-per-case invariant documented
   * above the dispatch switch.
   */
  private async enforceConstructedHostSsrfGuard(
    label: unknown,
    field: string,
    hostSuffix: string,
    vendorLabel: string,
    labelRe: RegExp = CONNECTOR_SUBDOMAIN_RE,
    formatHint = 'a bare subdomain label (letters, digits and hyphens; no dots, slashes or other punctuation)',
  ): Promise<void> {
    if (!this.isPresent(label, field)) return;
    if (!labelRe.test(label)) {
      throw new BadRequestException({
        code: INVALID_CONNECTOR_HOST_LABEL,
        message: `${field} must be ${formatHint}.`,
        errors: [{ property: field, constraints: { format: `${field} must be ${formatHint}` } }],
      });
    }
    await this.enforceHostSsrfGuard(`${label}${hostSuffix}`, vendorLabel);
  }

  /**
   * Guard the Datadog `site` credential. The runner (datadog/_shared.ts
   * `assertDatadogSite`) gates the tenant-supplied `site` on a CLOSED allowlist
   * and then dials `https://api.${site}`. svc mirrors both halves:
   *   1. reject any `site` outside DATADOG_ALLOWED_SITES (byte-identical to the
   *      runner's set) — `site` is a full domain, not a bare label, so the
   *      constructed-host DNS-label rule does not apply and this allowlist is the
   *      format anchor; and
   *   2. DNS-guard the ACTUAL dialled host `api.${site}` — NOT the bare `site`,
   *      which nobody dials (the prior guard validated a host that never egresses).
   *
   * Reads exactly ONE key (`site`), preserving the one-key-per-case invariant the
   * both-orderings dispatch in `guardEgress` depends on.
   *
   * The allowlist throw sits AFTER the switch-level isDeployedEnv gate (line ~474),
   * so it relaxes in dev/test alongside the onelogin/workable format throws — same
   * policy as the constructed-host format checks.
   */
  private async enforceDatadogSiteSsrfGuard(site: unknown): Promise<void> {
    if (!this.isPresent(site, 'site')) return;
    const normalised = site.toLowerCase();
    if (!DATADOG_ALLOWED_SITES.has(normalised)) {
      throw new BadRequestException({
        code: INVALID_DATADOG_SITE,
        message: `site must be a recognised Datadog site (${[...DATADOG_ALLOWED_SITES].join(', ')}).`,
        errors: [{ property: 'site', constraints: { allowlist: 'site must be a recognised Datadog site' } }],
      });
    }
    // DNS is case-insensitive; normalise the dialled host to match the runner's
    // `https://api.${site.toLowerCase()}`.
    await this.enforceHostSsrfGuard(`api.${normalised}`, 'Datadog');
  }

  /**
   * Public entry point to the schema-driven SSRF guard, for callers OUTSIDE
   * this service that forward user-supplied connector fields to a server-side
   * fetch/socket (today: the vendor-level credential-test controller, which
   * dispatches `fields` straight to the runner test adapter without persisting).
   *
   * Routes through the SAME single dispatcher the create / fast-patch / JIT
   * paths use, so a credential-test can never reach the adapter with a private-
   * IP / loopback / metadata host that the save path would have rejected
   * (Task 1.1 PATTERN-SSRF). No-ops for vendors with no URL/host field, and —
   * via the delegate's gate — in dev/test (CONNSAVE-SSRF D3).
   */
  async enforceCredentialFieldsSsrfGuard(vendor: string, fields: Record<string, unknown>): Promise<void> {
    await this.enforceSchemaRegisteredUrlSsrfGuard(vendor, fields);
  }

  /**
   * Defence-in-depth mirror of runner's `assertGoogleServiceAccountJson`
   * (runner/src/shared/googleServiceAccount.ts, F3 CRITICAL).
   *
   * `GoogleAuth.fromJSON()` dispatches on `type`, and FOUR of its branches read
   * an attacker-controlled URL straight out of the blob (`external_account` →
   * credential_source.url / token_url; `impersonated_service_account` →
   * service_account_impersonation_url, whose SUFFIX only is regex-checked;
   * `external_account_authorized_user` → token_url; `gdch_service_account` →
   * token_uri) and then send a credential-bearing request to it. None of those
   * SDK paths route through `connectorFetch`, so no per-hop IP pin applies. This
   * is an ALLOWLIST, not a denylist of those four, so a fifth branch added by a
   * future SDK version fails closed as well.
   *
   * Deliberately NOT gated on `isDeployedEnv()`, unlike every host check in this
   * service. The dev carve-out exists because a localhost TARGET is legitimate
   * in local dev; a non-service_account credential TYPE is not legitimate in any
   * environment — it is either an attack or a user error, and the right answer is
   * the same everywhere. Do not "harmonise" this with the gated checks.
   *
   * Reads exactly ONE key (`serviceAccountJson`), preserving the one-key-per-case
   * invariant the both-orderings dispatch in `guardEgress` depends on (see the
   * comment above the switch below). Do NOT also read `projectId`.
   */
  enforceGoogleServiceAccountShape(vendor: string, credsJson: Record<string, unknown>): void {
    if (!GOOGLE_SERVICE_ACCOUNT_VENDORS.has(vendor)) return;

    const raw = credsJson['serviceAccountJson'];
    // Absent/blank is the schema validator's business, not ours.
    if (raw === undefined || raw === null || raw === '') return;

    // Anything but a string is judged as it is, by the shape check below. (svc-007-01)
    let parsed: unknown;
    try {
      parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      throw new BadRequestException({
        code: INVALID_GOOGLE_SERVICE_ACCOUNT,
        message: 'serviceAccountJson is not valid JSON.',
        errors: [
          {
            property: 'serviceAccountJson',
            constraints: { json: 'serviceAccountJson must be a JSON object' },
          },
        ],
      });
    }

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new BadRequestException({
        code: INVALID_GOOGLE_SERVICE_ACCOUNT,
        message: 'Invalid service account JSON: expected a JSON object with "type": "service_account".',
        errors: [
          {
            property: 'serviceAccountJson',
            constraints: { shape: 'serviceAccountJson must be a JSON object' },
          },
        ],
      });
    }

    const type = (parsed as Record<string, unknown>)['type'];
    if (type !== GOOGLE_SERVICE_ACCOUNT_TYPE) {
      throw new BadRequestException({
        code: INVALID_GOOGLE_SERVICE_ACCOUNT,
        message:
          `Invalid service account JSON: "type" must be "service_account" (got ${describeType(type)}). ` +
          'Download the key from GCP Console -> IAM & Admin -> Service Accounts -> Keys -> Add Key -> JSON. ' +
          'Workload-identity-federation, impersonated-service-account, authorized-user and GDCH credential files are not supported.',
        errors: [
          {
            property: 'serviceAccountJson',
            constraints: { type: 'serviceAccountJson.type must be "service_account"' },
          },
        ],
      });
    }
  }

  /**
   * Dispatch SSRF guards for the G7 union of schema-registered connectors that
   * carry user-supplied base URLs or hostnames. Called from `validateCredsShape`
   * after `validateCredsViaSchema` confirms field shape. Sec G7.
   */
  async enforceSchemaRegisteredUrlSsrfGuard(vendor: string, credsJson: Record<string, unknown>): Promise<void> {
    // Runs in EVERY environment — see enforceGoogleServiceAccountShape's docblock.
    // A credential TYPE is not an egress target, so the dev/LAN carve-out below
    // does not apply to it. Deliberate divergence from the onelogin/workable
    // subdomain FORMAT throws in the switch, which sit after the gate.
    this.enforceGoogleServiceAccountShape(vendor, credsJson);

    // CONNSAVE-SSRF D3: SSRF enforcement is an egress-time control for DEPLOYED
    // envs. In dev/test (explicit NODE_ENV allowlist — isDeployedEnv, SVC-SEC-009)
    // localhost/LAN connector targets are legitimate local integrations.
    // Gated here as well as in each delegate so the format-validation throws in
    // this switch (onelogin / workable subdomain shapes) also relax in dev.
    if (!isDeployedEnv()) return;
    // CONNSAVE-SSRF invariant: every case below MUST read exactly ONE key off
    // credsJson — including the constructed-host cases (subdomain/domain/instance/
    // site/accountName), each of which reads a single field before building the
    // host string. This holds for all ~46 cases today.
    //
    // Why it matters: guardEgress's both-orderings dispatch
    // (connectorInstanceInternal.service.ts) guards a vendor twice — once as
    // {...metadata,...parsed}, once as {...parsed,...metadata} — and relies on
    // that being a COMPLETE check. With one key per case, the two orderings
    // between them cover every value that key can hold across the two views, so
    // one of the two dispatches always sees whatever value the materialiser
    // actually reads. A case reading TWO keys breaks this: a materialiser could
    // read metadata[a] mixed with parsed[b], a combination NEITHER ordering
    // dispatches, silently reopening the mixed-view bypass (the class T9 proved
    // live-exploitable).
    //
    // If a future vendor genuinely needs two fields, do NOT add a second key to
    // its case here without also either (a) having guardEgress dispatch that
    // vendor on both views explicitly, or (b) making every materialiser for it
    // read one canonical view and dropping the second dispatch.
    switch (vendor) {
      case 'vertex-ai':
        if (credsJson.location !== undefined && (typeof credsJson.location !== 'string' || !/^[a-z0-9-]{1,63}$/i.test(credsJson.location))) {
          throw new BadRequestException({
            code: 'CONNECTOR_HOST_NOT_ALLOWED',
            message: 'Vertex AI location must be a valid region identifier (e.g. us-central1)',
          });
        }
        if (credsJson.projectId !== undefined && (typeof credsJson.projectId !== 'string' || !/^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(credsJson.projectId) || credsJson.projectId.includes('..'))) {
          throw new BadRequestException({
            code: 'CONNECTOR_HOST_NOT_ALLOWED',
            message: 'Vertex AI projectId is not a valid GCP project ID',
          });
        }
        break;
      case 'elasticsearch':
        await this.enforceUrlSsrfGuard(credsJson.baseUrl, 'baseUrl', 'Elasticsearch');
        break;
      // qdrant / weaviate: baseUrl is the tenant's own cluster endpoint
      // (Qdrant Cloud / Weaviate Cloud or self-hosted) — same tenant-URL
      // shape as elasticsearch, single key per case (see the invariant
      // comment above this switch).
      case 'qdrant':
        await this.enforceUrlSsrfGuard(credsJson.baseUrl, 'baseUrl', 'Qdrant');
        break;
      case 'weaviate':
        await this.enforceUrlSsrfGuard(credsJson.baseUrl, 'baseUrl', 'Weaviate');
        break;
      case 'connectwise':
        // siteUrl is a bare hostname (e.g. api-na.myconnectwise.net), not a full URL.
        // enforceHostSsrfGuard prepends https:// internally to resolve the host.
        // Mirrors the Magento/Okta pattern.
        await this.enforceHostSsrfGuard(credsJson.siteUrl, 'ConnectWise');
        break;
      case 'magento':
        await this.enforceHostSsrfGuard(credsJson.domain, 'Magento');
        break;
      case 'woocommerce':
        await this.enforceUrlSsrfGuard(credsJson.storeUrl, 'storeUrl', 'WooCommerce');
        break;
      case 'splunk':
        await this.enforceUrlSsrfGuard(credsJson.baseUrl, 'baseUrl', 'Splunk');
        break;
      case 'gitlab':
        // baseUrl is optional — only guard when provided
        if (credsJson.baseUrl) await this.enforceUrlSsrfGuard(credsJson.baseUrl, 'baseUrl', 'GitLab');
        break;
      case 'zuora':
        await this.enforceUrlSsrfGuard(credsJson.baseUrl, 'baseUrl', 'Zuora');
        break;
      case 'shopware':
        await this.enforceUrlSsrfGuard(credsJson.baseUrl, 'baseUrl', 'Shopware');
        break;
      case 'okta':
        await this.enforceHostSsrfGuard(credsJson.domain, 'Okta');
        break;
      case 'databricks':
        await this.enforceHostSsrfGuard(credsJson.host, 'Databricks');
        break;
      case 'canvas':
        await this.enforceHostSsrfGuard(credsJson.domain, 'Canvas');
        break;
      case 'sftp':
        await this.enforceSftpHostSsrfGuard(credsJson.host);
        break;
      // SQL/broker connectors: schema-registered, so they take this path and never
      // reach the switch-case host guards in validateCredsShape. Without these cases a
      // flow author could point the runner at a private-IP database/broker (SSRF).
      // (redis is NOT schema-registered — its switch-case guard still applies.)
      case 'postgres':
        await this.enforceHostSsrfGuard(credsJson.host, 'Postgres');
        break;
      case 'mysql':
        await this.enforceHostSsrfGuard(credsJson.host, 'MySQL');
        break;
      case 'mssql':
        await this.enforceHostSsrfGuard(credsJson.server, 'MSSQL');
        break;
      case 'rabbitmq':
        await this.enforceHostSsrfGuard(credsJson.host, 'RabbitMQ');
        break;
      // Bare-host connectors (schema-registered; switch-case guards were dead code).
      case 'redis-streams':
        await this.enforceHostSsrfGuard(credsJson.host, 'Redis Streams');
        break;
      case 'smtp':
        await this.enforceHostSsrfGuard(credsJson.host, 'SMTP');
        break;
      case 'auth0':
        await this.enforceHostSsrfGuard(credsJson.domain, 'Auth0');
        break;
      // URL-bearing connectors whose URL field is NOT declared on the generic
      // authType DTO (so the format-DTO pass strips it) and which had no guard.
      case 'mcp':
        await this.enforceUrlSsrfGuard(credsJson.serverUrl, 'serverUrl', 'MCP');
        break;
      case 'azure-openai':
        await this.enforceUrlSsrfGuard(credsJson.endpoint, 'endpoint', 'Azure OpenAI');
        break;
      case 'docusign':
        await this.enforceUrlSsrfGuard(credsJson.baseUrl, 'baseUrl', 'DocuSign');
        break;
      case 'sugarcrm':
        await this.enforceUrlSsrfGuard(credsJson.instanceUrl, 'instanceUrl', 'SugarCRM');
        break;
      // zoho-crm / zoho-books / zoho-desk: no user-supplied URL fields in the new
      // Self-Client refresh-token schema. The accounts.zoho.{dc} token URL is derived
      // from a closed dataCenter enum — no SSRF guard needed here.
      case 'tableau':
        await this.enforceUrlSsrfGuard(credsJson.serverUrl, 'serverUrl', 'Tableau');
        break;
      case 'ortto':
        await this.enforceUrlSsrfGuard(credsJson.apiHost, 'apiHost', 'Ortto');
        break;
      case 'dynamics365':
        await this.enforceUrlSsrfGuard(credsJson.dataverseUrl, 'dataverseUrl', 'Dynamics 365');
        break;
      case 'salesforce':
        // myDomainUrl (renamed from loginUrl in the 2026-07-12 SOAP->OAuth cutover)
        // was only checked by @IsUrl (string-only, no DNS). DNS-resolving guard.
        await this.enforceUrlSsrfGuard(credsJson.myDomainUrl, 'myDomainUrl', 'Salesforce');
        break;
      // P0.1 defense-in-depth: vendors added in Task 1.1 ─────────────────────
      // activecampaign: tenant supplies a full account URL (e.g. https://myco.api-us1.com).
      // Runner uses it as the base URL — validate it DNS-resolves to a public host.
      case 'activecampaign':
        await this.enforceUrlSsrfGuard(credsJson.accountUrl, 'accountUrl', 'ActiveCampaign');
        break;
      // datadog: tenant supplies a site domain (e.g. datadoghq.com, datadoghq.eu).
      // Runner gates `site` on a CLOSED allowlist (assertDatadogSite) and dials
      // https://api.${site}. svc mirrors BOTH: allowlist the site, then DNS-guard
      // the actual dialled host api.${site} — NOT the bare site nobody dials. Reads
      // exactly ONE key (site).
      case 'datadog':
        await this.enforceDatadogSiteSsrfGuard(credsJson.site);
        break;
      // The constructed-host vendors below all interpolate ONE tenant-supplied
      // label into a fixed vendor suffix, so they all go through
      // enforceConstructedHostSsrfGuard: label FORMAT first (else the suffix is
      // not the trust anchor it looks like — see that helper's docblock), then the
      // DNS-resolving check on the fully-qualified host. Guarding the bare label
      // instead would check a name nobody dials (same reasoning as onelogin).
      // Rebinding on these hosts is closed by the runner's own pinning in
      // connectorFetch, not here (see the class-level ACCEPTED RISK note).
      //
      // freshdesk: runner builds https://${subdomain}.freshdesk.com.
      case 'freshdesk':
        await this.enforceConstructedHostSsrfGuard(credsJson.subdomain, 'subdomain', '.freshdesk.com', 'Freshdesk');
        break;
      // freshservice: runner builds https://${domain}.freshservice.com.
      case 'freshservice':
        await this.enforceConstructedHostSsrfGuard(credsJson.domain, 'domain', '.freshservice.com', 'Freshservice');
        break;
      // servicenow: runner builds https://${instance}.service-now.com.
      case 'servicenow':
        await this.enforceConstructedHostSsrfGuard(credsJson.instance, 'instance', '.service-now.com', 'ServiceNow');
        break;
      // chargebee: runner builds https://${site}.chargebee.com.
      case 'chargebee':
        await this.enforceConstructedHostSsrfGuard(credsJson.site, 'site', '.chargebee.com', 'Chargebee');
        break;
      // maxio: runner builds https://${subdomain}.chargify.com.
      case 'maxio':
        await this.enforceConstructedHostSsrfGuard(credsJson.subdomain, 'subdomain', '.chargify.com', 'Maxio');
        break;
      // wufoo: runner builds https://${subdomain}.wufoo.com.
      case 'wufoo':
        await this.enforceConstructedHostSsrfGuard(credsJson.subdomain, 'subdomain', '.wufoo.com', 'Wufoo');
        break;
      // mailchimp: API key only; datacenter is extracted from the key suffix (e.g. -us21)
      // by the runner — no tenant-supplied URL or host flows through svc. N/A.
      // Connection-string / broker-list connectors need the host parsed out first.
      case 'mongodb':
        await this.enforceMongoConnectionStringSsrfGuard(credsJson.connectionString);
        break;
      case 'kafka':
        await this.enforceKafkaBrokersSsrfGuard(credsJson.brokers);
        break;
      case 'ldap':
        // LDAP url is tenant-supplied (ldap://host:port or ldaps://host:port).
        // Rewrite to https:// so assertPublicUrlAsync can do DNS-resolving validation.
        // Guard rejects private/loopback/link-local/metadata targets. (Wave-3 Batch 29b)
        await this.enforceUrlSsrfGuard(typeof credsJson.url === 'string' ? credsJson.url.replace(/^ldaps?:\/\//i, 'https://') : credsJson.url, 'url', 'LDAP');
        break;
      // onelogin: runner builds https://${subdomain}.onelogin.com.
      // The subdomain is tenant-supplied; the testInstance path reaches this guard
      // BEFORE the DTO @Matches pass, so an unvalidated value like `evil.com#`
      // would concatenate to `evil.com#.onelogin.com`, which `new URL` parses as
      // host `evil.com` (the `.onelogin.com` suffix demoted to a fragment) —
      // silently bypassing the *.onelogin.com trust anchor (onelogin-secrev P1).
      // Routes through the SAME enforceConstructedHostSsrfGuard as the six vendors
      // above, so the label rule is CONNECTOR_SUBDOMAIN_RE — byte-identical to the
      // runner's assertConnectorSubdomain (single-char allowed, bounded ≤63, no
      // trailing hyphen), the guard the runner actually dials through. The prior
      // bespoke regex was STRICTER on single-char (rejected a label the runner
      // accepts) and produced a bespoke code with no errors[] array.
      case 'onelogin':
        await this.enforceConstructedHostSsrfGuard(credsJson.subdomain, 'subdomain', '.onelogin.com', 'OneLogin');
        break;
      // workable: runner builds https://${subdomain}.workable.com.
      // Same canonical helper as onelogin/the six vendors above. The prior bespoke
      // regex `/^[a-z0-9][a-z0-9-]*$/i` was LOOSER than the runner — it accepted a
      // TRAILING hyphen and had NO length bound — so svc could persist a subdomain
      // the runner's assertConnectorSubdomain would reject at dial time. The
      // canonical CONNECTOR_SUBDOMAIN_RE closes that gap.
      case 'workable':
        await this.enforceConstructedHostSsrfGuard(credsJson.subdomain, 'subdomain', '.workable.com', 'Workable');
        break;
      // sqs: queueUrl is a full tenant-supplied URL used by the AWS SDK to derive
      // the request host and region. @IsPublicUrl is string-only (no DNS resolution);
      // replace with DNS-resolving guard on every surface.
      case 'sqs':
        await this.enforceUrlSsrfGuard(credsJson.queueUrl, 'queueUrl', 'SQS');
        break;
      // ollama: baseUrl is the only credential — a self-hosted server URL.
      // DNS-resolving guard replaces the prod-only NODE_ENV gate that was in
      // ollamaTestWithSsrfGate.
      case 'ollama':
        await this.enforceUrlSsrfGuard(credsJson.baseUrl, 'baseUrl', 'Ollama');
        break;
      // zendesk: tenant supplies a subdomain → https://${subdomain}.zendesk.com.
      // The runner validates the subdomain's FORMAT but does not resolve it, so
      // without this guard a real zendesk subdomain pointing at a private IP would
      // reach egress unchecked. Guard the fully-qualified constructed host. (The
      // rebinding variant is closed by the runner's connectorFetch pinning, not by
      // this check — see the class-level ACCEPTED RISK note.)
      case 'zendesk':
        await this.enforceConstructedHostSsrfGuard(credsJson.subdomain, 'subdomain', '.zendesk.com', 'Zendesk');
        break;
      // azure-blob: accountName constructs https://${accountName}.blob.core.windows.net.
      // No runner-side DNS validation — guard the constructed host. The label rule
      // is the STORAGE-ACCOUNT charset, not the generic DNS-label one: hyphens and
      // uppercase are legal DNS but illegal account names, and matching runner's
      // assertAzureAccountName exactly is what keeps the two layers in agreement.
      case 'azure-blob':
        await this.enforceConstructedHostSsrfGuard(credsJson.accountName, 'accountName', '.blob.core.windows.net', 'Azure Blob', AZURE_ACCOUNT_NAME_RE, '3-24 lowercase letters and digits (Azure Storage account naming rules)');
        break;
      // generic_http (OAUTH2_CLIENT_CREDENTIALS): tokenUrl is tenant-supplied and
      // is used as the token endpoint for every OAuth2 flow. The NONE auth-type
      // fast path (isNoneVaultlessMode) has no URL field — only OAUTH2_CC does.
      // Guard when the field is present.
      case 'generic_http':
        await this.enforceUrlSsrfGuard(credsJson.tokenUrl, 'tokenUrl', 'Generic HTTP');
        break;
      // s3 (SVC-SEC-002): endpoint is a tenant-supplied custom S3-compatible
      // host (Minio/R2/etc). @IsPublicUrl on S3CredentialsDTO is string-only
      // (no DNS resolution, literal-private-IP-only) — a public hostname whose
      // A-record resolves to a private/loopback/metadata address passed it.
      // DNS-resolving guard when the field is present (unset = AWS S3 itself).
      case 's3':
        await this.enforceUrlSsrfGuard(credsJson.endpoint, 'endpoint', 'S3');
        break;
      default:
        break;
    }
  }

  /**
   * SSRF guard for a MongoDB connection string. The host(s) are embedded in the
   * URI (standard `mongodb://` allows a comma-separated replica-set host list;
   * `mongodb+srv://` a single host), so they must be parsed out before guarding.
   * An unparseable connection string is rejected rather than failing open.
   *
   * `mongodb+srv://` gap (runner-26-F1 / H27): for SRV URIs the seed host may be
   * a public DNS name while the _mongodb._tcp.<seed> SRV records point to private
   * or internal targets that the driver will actually dial. The guard MUST resolve
   * the SRV record and validate EACH target hostname independently. Fail closed:
   * if the SRV lookup itself fails (ENOTFOUND, SERVFAIL, timeout) the URI is
   * rejected — an unresolvable SRV name cannot be trusted.
   *
   * WHY THE +srv SEED IS NOT A/AAAA-GATED (roulette credssrf F1). A seedlist name
   * publishes SRV and TXT records and, per the MongoDB Initial DNS Seedlist
   * Discovery spec, need not publish A/AAAA at all — Atlas does not. `dns.lookup`
   * on such a name returns ENOTFOUND, and `assertPublicUrlAsync` deliberately
   * collapses ENOTFOUND into "host not allowed", so running the seed through the
   * DNS-resolving guard rejected EVERY legitimate `mongodb+srv://` URI in
   * production and staging — at save and again at each resolution — and made the
   * SRV-target logic below unreachable for exactly the URIs it was written for.
   * The seed is also not a host anybody connects to: the driver dials the SRV
   * targets. So the seed gets the checks that are decidable WITHOUT DNS
   * (`assertPublicUrlSync`: scheme, userinfo, loopback name, literal
   * private/metadata IP) and the hosts that are actually dialled get the full
   * DNS-resolving check. Net security posture is unchanged-or-better: every
   * dialled host is still validated, and a check on a name nobody dials is gone.
   */
  async enforceMongoConnectionStringSsrfGuard(connectionString: unknown): Promise<void> {
    // CONNSAVE-SSRF D3: SSRF enforcement is an egress-time control for DEPLOYED
    // envs. In dev/test (explicit NODE_ENV allowlist — isDeployedEnv, SVC-SEC-009)
    // localhost/LAN connector targets are legitimate local integrations.
    if (!isDeployedEnv()) return;
    if (!this.isPresent(connectionString, 'connectionString')) return;
    const hosts = parseMongoConnectionHosts(connectionString);
    if (hosts.length === 0) {
      throw new BadRequestException({
        message: 'Invalid MongoDB credentials',
        errors: [{ property: 'connectionString', constraints: { format: 'connectionString is not a valid MongoDB URI' } }],
      });
    }

    const isSrv = /^mongodb\+srv:\/\//i.test(connectionString);
    if (!isSrv) {
      // Standard `mongodb://`: the seed list IS the set of hosts the driver
      // dials, so every member gets the full DNS-resolving check and an
      // unresolvable one still fails closed.
      for (const host of hosts) {
        await this.enforceHostSsrfGuard(host, 'MongoDB');
      }
      return;
    }

    // hosts[0] is the single seed host for mongodb+srv:// (parseMongoConnectionHosts
    // returns a 1-element array for +srv URIs — no comma-separated list).
    const seed = hosts[0];
    // No-DNS shape check on the seed — see the +srv note in this docblock for why
    // it is not the resolving one. `assertPublicUrlSync` still rejects `localhost`
    // / `*.localhost`, any literal private/loopback/link-local/metadata IP
    // (including the numeric-encoded forms `normalizeNumericHost` unpacks),
    // embedded userinfo and a non-http(s) scheme.
    try {
      assertPublicUrlSync(`https://${seed}`, 'connectionString');
    } catch (err) {
      throw isMalformedUrlError(err, 'connectionString') ? this.notAValidUrl('connectionString') : this.hostNotAllowed('connectionString');
    }

    // SRV-target guard: mongodb+srv:// URIs nominate a seed host whose
    // _mongodb._tcp SRV record carries the real target hosts. The seed may be a
    // public cloud DNS name while the SRV targets resolve to private/internal
    // addresses — guarding only the seed is insufficient (H27 / runner-26-F1).
    const srvName = `_mongodb._tcp.${seed}`;
    let srvRecords: Array<{ name: string; port: number; priority: number; weight: number }>;
    try {
      srvRecords = await resolveSrv(srvName);
    } catch (err) {
      if (isDnsUnavailable(err)) throw this.dnsUnavailable('connectionString');
      // Fail closed: an unresolvable SRV record is treated like a blocked host.
      // Do NOT log the seed hostname — SSRF oracle risk.
      throw new BadRequestException({
        message: HOST_NOT_ALLOWED_MESSAGE,
        code: CONNECTOR_HOST_NOT_ALLOWED,
        errors: [{ property: 'connectionString', constraints: { ssrf: 'connectionString SRV record could not be resolved; host not allowed' } }],
      });
    }
    // An empty answer means nothing was validated. Since the seed is no longer
    // DNS-gated, accepting it here would leave the URI with no resolved host
    // checked at all — reject, same as a failed lookup.
    if (srvRecords.length === 0) {
      throw new BadRequestException({
        message: HOST_NOT_ALLOWED_MESSAGE,
        code: CONNECTOR_HOST_NOT_ALLOWED,
        errors: [{ property: 'connectionString', constraints: { ssrf: 'connectionString SRV record listed no targets; host not allowed' } }],
      });
    }
    for (const record of srvRecords) {
      await this.enforceHostSsrfGuard(record.name, 'MongoDB');
    }
  }

  /**
   * SSRF guard for a Kafka bootstrap broker list (comma-separated `host:port`
   * pairs). Each broker hostname is guarded individually, and a token that does
   * not yield a host is REJECTED rather than skipped.
   *
   * Skipping was the bug (roulette credssrf F4): `if (host)` let `brokers: ','`
   * or `'  '` traverse the whole guard without a single check, where the mongo
   * guard on the very next field fails closed on unparseable input. The
   * DTO-layer `@IsPublicBrokerList` does not cover the gap either — the
   * KAFKA_SASL arm has no format DTO, so this guard is the only validation that
   * list sees.
   */
  async enforceKafkaBrokersSsrfGuard(brokers: unknown): Promise<void> {
    // CONNSAVE-SSRF D3: SSRF enforcement is an egress-time control for DEPLOYED
    // envs. In dev/test (explicit NODE_ENV allowlist — isDeployedEnv, SVC-SEC-009)
    // localhost/LAN connector targets are legitimate local integrations.
    if (!isDeployedEnv()) return;
    // An absent/empty field is the schema validator's business, not ours —
    // matching every other guard here. A NON-empty string that parses to nothing
    // is ours, and is rejected below.
    if (!this.isPresent(brokers, 'brokers')) return;
    for (const broker of brokers.split(',')) {
      // Kafka broker addresses have no userinfo component. An '@' would let
      // `https://${host}` parse the part after '@' as the host, checking the wrong
      // target — reject it rather than guess (fail closed).
      if (broker.includes('@')) {
        throw new BadRequestException({
          message: 'Invalid Kafka credentials',
          errors: [{ property: 'brokers', constraints: { format: 'broker address must not contain "@"' } }],
        });
      }
      const host = parseHostPort(broker);
      if (!host) {
        throw new BadRequestException({
          message: 'Invalid Kafka credentials',
          errors: [{ property: 'brokers', constraints: { format: 'brokers must be a comma-separated list of host:port addresses, with no blank entries' } }],
        });
      }
      await this.enforceHostSsrfGuard(host, 'Kafka');
    }
  }

  /**
   * DNS-resolving SSRF guard for URL-bearing connector credentials (full URL
   * rather than bare hostname). Applied to Elasticsearch, ConnectWise, Magento,
   * WooCommerce, Splunk, GitLab, Zuora, Shopware, Okta, Canvas.
   *
   * `_vendorLabel` is retained but intentionally unused — see
   * `enforceHostSsrfGuard`. Sec G7.
   */
  async enforceUrlSsrfGuard(rawUrl: unknown, field: string, _vendorLabel: string): Promise<void> {
    // CONNSAVE-SSRF D3: SSRF enforcement is an egress-time control for DEPLOYED
    // envs. In dev/test (explicit NODE_ENV allowlist — isDeployedEnv, SVC-SEC-009)
    // localhost/LAN connector targets are legitimate local integrations.
    if (!isDeployedEnv()) return;
    if (!this.isPresent(rawUrl, field)) return;

    // DNS-resolving in every DEPLOYED environment — matches enforceHostSsrfGuard
    // / enforceSftpHostSsrfGuard. The pre-Task-1.1 prod-only gate fell back to
    // the sync literal-IP check in staging, which could NOT catch a
    // DNS-rebinding hostname that resolves to a private IP — so a URL-bearing
    // vendor (elasticsearch, splunk, woocommerce, gitlab, zuora, shopware,
    // connectwise, …) was under-guarded everywhere except prod. Tests mock
    // assertPublicUrlAsync at the module boundary, so the switch is transparent
    // to them.
    await this.assertPublicTarget(rawUrl, field);
  }
}
