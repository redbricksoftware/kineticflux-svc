import { BadRequestException, Injectable } from '@nestjs/common';
import { resolveSrv } from 'node:dns/promises';
import { assertPublicUrlAsync } from '@kineticflux/shared-dto/network';
import { isDeployedEnv } from '../../shared/config/isDeployedEnv.js';

/**
 * Machine-readable discriminator on every ssrf-constraint rejection this guard
 * throws. Callers (and the UI) key off the code rather than the message string.
 */
export const CONNECTOR_HOST_NOT_ALLOWED = 'CONNECTOR_HOST_NOT_ALLOWED';

/**
 * The single user-facing message for an ssrf-constraint rejection. Says what was
 * actually wrong (the target host) instead of implicating the credential values.
 */
const HOST_NOT_ALLOWED_MESSAGE = 'host not allowed (resolves to private/loopback/metadata address)';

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
   */
  async enforceSftpHostSsrfGuard(host: unknown): Promise<void> {
    // CONNSAVE-SSRF D3: SSRF enforcement is an egress-time control for DEPLOYED
    // envs. In dev/test (explicit NODE_ENV allowlist — isDeployedEnv, SVC-SEC-009)
    // localhost/LAN connector targets are legitimate local integrations.
    if (!isDeployedEnv()) return;
    if (typeof host !== 'string') return;
    try {
      await assertPublicUrlAsync(`https://${host}`, 'host');
    } catch {
      throw new BadRequestException({
        message: HOST_NOT_ALLOWED_MESSAGE,
        code: CONNECTOR_HOST_NOT_ALLOWED,
        errors: [
          {
            property: 'host',
            constraints: { ssrf: 'host must not be a loopback / private / link-local / metadata address' },
          },
        ],
      });
    }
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
    if (typeof host !== 'string') return;
    try {
      await assertPublicUrlAsync(`https://${host}`, 'host');
    } catch {
      throw new BadRequestException({
        message: HOST_NOT_ALLOWED_MESSAGE,
        code: CONNECTOR_HOST_NOT_ALLOWED,
        errors: [
          {
            property: 'host',
            constraints: { ssrf: 'host must not be a loopback / private / link-local / metadata address' },
          },
        ],
      });
    }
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
    if (typeof raw !== 'string' || raw.length === 0) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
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
      case 'elasticsearch':
        await this.enforceUrlSsrfGuard(credsJson.baseUrl, 'baseUrl', 'Elasticsearch');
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
      // datadog: tenant supplies a site hostname (e.g. datadoghq.com, datadoghq.eu).
      // Runner builds https://api.${site} — validate the bare site host.
      case 'datadog':
        await this.enforceHostSsrfGuard(credsJson.site, 'Datadog');
        break;
      // freshdesk: tenant supplies a subdomain; runner builds https://${subdomain}.freshdesk.com.
      // Validate the FULLY-QUALIFIED host — guarding the bare subdomain would check a
      // name nobody dials (same pattern as onelogin). This catches a subdomain whose DNS
      // resolves to a private address; rebinding on this host is closed by the runner's
      // own pinning in connectorFetch, not here (see the class-level ACCEPTED RISK note).
      case 'freshdesk':
        if (typeof credsJson.subdomain === 'string' && credsJson.subdomain) {
          await this.enforceHostSsrfGuard(`${credsJson.subdomain}.freshdesk.com`, 'Freshdesk');
        }
        break;
      // freshservice: tenant supplies a domain; runner builds https://${domain}.freshservice.com.
      case 'freshservice':
        if (typeof credsJson.domain === 'string' && credsJson.domain) {
          await this.enforceHostSsrfGuard(`${credsJson.domain}.freshservice.com`, 'Freshservice');
        }
        break;
      // servicenow: tenant supplies an instance name; runner builds https://${instance}.service-now.com.
      case 'servicenow':
        if (typeof credsJson.instance === 'string' && credsJson.instance) {
          await this.enforceHostSsrfGuard(`${credsJson.instance}.service-now.com`, 'ServiceNow');
        }
        break;
      // chargebee: tenant supplies a site name; runner builds https://${site}.chargebee.com.
      case 'chargebee':
        if (typeof credsJson.site === 'string' && credsJson.site) {
          await this.enforceHostSsrfGuard(`${credsJson.site}.chargebee.com`, 'Chargebee');
        }
        break;
      // maxio: tenant supplies a subdomain; runner builds https://${subdomain}.chargify.com.
      case 'maxio':
        if (typeof credsJson.subdomain === 'string' && credsJson.subdomain) {
          await this.enforceHostSsrfGuard(`${credsJson.subdomain}.chargify.com`, 'Maxio');
        }
        break;
      // wufoo: tenant supplies a subdomain; runner builds https://${subdomain}.wufoo.com.
      case 'wufoo':
        if (typeof credsJson.subdomain === 'string' && credsJson.subdomain) {
          await this.enforceHostSsrfGuard(`${credsJson.subdomain}.wufoo.com`, 'Wufoo');
        }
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
        if (typeof credsJson.url === 'string' && credsJson.url) {
          const normalised = credsJson.url.replace(/^ldaps?:\/\//i, 'https://');
          await this.enforceUrlSsrfGuard(normalised, 'url', 'LDAP');
        }
        break;
      case 'onelogin':
        // subdomain is tenant-supplied (e.g. `acme` for acme.onelogin.com).
        // Validate the subdomain FORMAT before building the host. The testInstance
        // path reaches this guard before the DTO @Matches pass runs, so an
        // unvalidated value like `evil.com#` would concatenate to
        // `evil.com#.onelogin.com`, which `new URL` parses as host `evil.com`
        // (the `.onelogin.com` suffix becomes a fragment) — silently bypassing the
        // *.onelogin.com trust anchor (onelogin-secrev P1). Regex mirrors the DTO
        // @Matches + runner ONELOGIN_SUBDOMAIN_RE.
        if (typeof credsJson.subdomain === 'string' && credsJson.subdomain) {
          if (!/^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$|^[a-z0-9]{2}$/i.test(credsJson.subdomain)) {
            throw new BadRequestException({
              code: 'INVALID_ONELOGIN_SUBDOMAIN',
              message: 'OneLogin subdomain must contain only letters, numbers, and hyphens (and cannot start or end with a hyphen).',
            });
          }
          await this.enforceHostSsrfGuard(`${credsJson.subdomain}.onelogin.com`, 'OneLogin');
        }
        break;
      // workable: tenant supplies a subdomain → https://${subdomain}.workable.com.
      // Validate the subdomain FORMAT first (reject #, /, :, dots that allow
      // host-injection e.g. `169.254.169.254#` → host parses as 169.254.169.254).
      // Then guard the fully-qualified constructed host. Mirrors the onelogin pattern.
      case 'workable':
        if (typeof credsJson.subdomain === 'string' && credsJson.subdomain) {
          if (!/^[a-z0-9][a-z0-9-]*$/i.test(credsJson.subdomain)) {
            throw new BadRequestException({
              code: 'INVALID_WORKABLE_SUBDOMAIN',
              message: 'Workable subdomain must contain only letters, numbers, and hyphens.',
            });
          }
          await this.enforceHostSsrfGuard(`${credsJson.subdomain}.workable.com`, 'Workable');
        }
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
        if (typeof credsJson.subdomain === 'string' && credsJson.subdomain) {
          await this.enforceHostSsrfGuard(`${credsJson.subdomain}.zendesk.com`, 'Zendesk');
        }
        break;
      // azure-blob: accountName constructs https://${accountName}.blob.core.windows.net.
      // No runner-side DNS validation — guard the constructed host.
      case 'azure-blob':
        if (typeof credsJson.accountName === 'string' && credsJson.accountName) {
          await this.enforceHostSsrfGuard(`${credsJson.accountName}.blob.core.windows.net`, 'Azure Blob');
        }
        break;
      // generic_http (OAUTH2_CLIENT_CREDENTIALS): tokenUrl is tenant-supplied and
      // is used as the token endpoint for every OAuth2 flow. The NONE auth-type
      // fast path (isNoneVaultlessMode) has no URL field — only OAUTH2_CC does.
      // Guard when the field is present.
      case 'generic_http':
        if (typeof credsJson.tokenUrl === 'string' && credsJson.tokenUrl) {
          await this.enforceUrlSsrfGuard(credsJson.tokenUrl, 'tokenUrl', 'Generic HTTP');
        }
        break;
      // s3 (SVC-SEC-002): endpoint is a tenant-supplied custom S3-compatible
      // host (Minio/R2/etc). @IsPublicUrl on S3CredentialsDTO is string-only
      // (no DNS resolution, literal-private-IP-only) — a public hostname whose
      // A-record resolves to a private/loopback/metadata address passed it.
      // DNS-resolving guard when the field is present (unset = AWS S3 itself).
      case 's3':
        if (typeof credsJson.endpoint === 'string' && credsJson.endpoint) {
          await this.enforceUrlSsrfGuard(credsJson.endpoint, 'endpoint', 'S3');
        }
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
   */
  async enforceMongoConnectionStringSsrfGuard(connectionString: unknown): Promise<void> {
    // CONNSAVE-SSRF D3: SSRF enforcement is an egress-time control for DEPLOYED
    // envs. In dev/test (explicit NODE_ENV allowlist — isDeployedEnv, SVC-SEC-009)
    // localhost/LAN connector targets are legitimate local integrations.
    if (!isDeployedEnv()) return;
    if (typeof connectionString !== 'string' || !connectionString) return;
    const hosts = parseMongoConnectionHosts(connectionString);
    if (hosts.length === 0) {
      throw new BadRequestException({
        message: 'Invalid MongoDB credentials',
        errors: [{ property: 'connectionString', constraints: { format: 'connectionString is not a valid MongoDB URI' } }],
      });
    }
    // Guard every seed host (standard mongodb:// replica-set list, or the single
    // mongodb+srv:// seed).
    for (const host of hosts) {
      await this.enforceHostSsrfGuard(host, 'MongoDB');
    }

    // SRV-target guard: mongodb+srv:// URIs nominate a seed host whose
    // _mongodb._tcp SRV record carries the real target hosts. The seed may be a
    // public cloud DNS name while the SRV targets resolve to private/internal
    // addresses — guarding only the seed is insufficient (H27 / runner-26-F1).
    const isSrv = /^mongodb\+srv:\/\//i.test(connectionString);
    if (!isSrv) return;

    // hosts[0] is the single seed host for mongodb+srv:// (parseMongoConnectionHosts
    // returns a 1-element array for +srv URIs — no comma-separated list).
    const seed = hosts[0];
    const srvName = `_mongodb._tcp.${seed}`;
    let srvRecords: Array<{ name: string; port: number; priority: number; weight: number }>;
    try {
      srvRecords = await resolveSrv(srvName);
    } catch {
      // Fail closed: an unresolvable SRV record is treated like a blocked host.
      // Do NOT log the seed hostname — SSRF oracle risk.
      throw new BadRequestException({
        message: HOST_NOT_ALLOWED_MESSAGE,
        code: CONNECTOR_HOST_NOT_ALLOWED,
        errors: [{ property: 'connectionString', constraints: { ssrf: 'connectionString SRV record could not be resolved; host not allowed' } }],
      });
    }
    for (const record of srvRecords) {
      await this.enforceHostSsrfGuard(record.name, 'MongoDB');
    }
  }

  /**
   * SSRF guard for a Kafka bootstrap broker list (comma-separated `host:port`
   * pairs). Each broker hostname is guarded individually.
   */
  async enforceKafkaBrokersSsrfGuard(brokers: unknown): Promise<void> {
    // CONNSAVE-SSRF D3: SSRF enforcement is an egress-time control for DEPLOYED
    // envs. In dev/test (explicit NODE_ENV allowlist — isDeployedEnv, SVC-SEC-009)
    // localhost/LAN connector targets are legitimate local integrations.
    if (!isDeployedEnv()) return;
    if (typeof brokers !== 'string' || !brokers) return;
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
      if (host) await this.enforceHostSsrfGuard(host, 'Kafka');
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
    if (typeof rawUrl !== 'string' || !rawUrl) return;

    // DNS-resolving in every DEPLOYED environment — matches enforceHostSsrfGuard
    // / enforceSftpHostSsrfGuard. The pre-Task-1.1 prod-only gate fell back to
    // the sync literal-IP check in staging, which could NOT catch a
    // DNS-rebinding hostname that resolves to a private IP — so a URL-bearing
    // vendor (elasticsearch, splunk, woocommerce, gitlab, zuora, shopware,
    // connectwise, …) was under-guarded everywhere except prod. Tests mock
    // assertPublicUrlAsync at the module boundary, so the switch is transparent
    // to them.
    try {
      await assertPublicUrlAsync(rawUrl, field);
    } catch {
      throw new BadRequestException({
        message: HOST_NOT_ALLOWED_MESSAGE,
        code: CONNECTOR_HOST_NOT_ALLOWED,
        errors: [
          {
            property: field,
            constraints: { ssrf: `${field} must not resolve to a loopback / private / link-local / metadata address` },
          },
        ],
      });
    }
  }
}
