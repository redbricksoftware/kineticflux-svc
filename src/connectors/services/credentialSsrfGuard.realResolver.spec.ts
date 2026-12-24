import { BadRequestException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { jest as jestEsm } from '@jest/globals';
import type { CredentialSchemaDTO } from '@kineticflux/shared-dto/connectors/credential-schema.dto';
import { join } from 'node:path';

// ─────────────────────────────────────────────────────────────────────────────
// Why this suite exists, separately from credentialSsrfGuard.service.spec.ts.
//
// That suite (and connectorInstance.service.spec.ts) mocks `assertPublicUrlAsync`
// ITSELF, so every host "resolves" exactly as the test dictates. That masked two
// real bugs at once:
//   - F1: the mongodb+srv:// SEED was run through the DNS-resolving guard, but an
//     Atlas seed publishes SRV/TXT and NO A/AAAA — `dns.lookup` returns ENOTFOUND
//     and the guard fails closed, so in a deployed env EVERY legitimate +srv URI
//     was rejected and the SRV-target logic below it was unreachable.
//   - F2: a constructed-host subdomain was interpolated unchecked, so `evil.com#`
//     made the guard validate `evil.com` (public — passes) while the vendor suffix
//     was demoted to a URL fragment.
//
// Here the REAL `assertPublicUrlAsync` runs — real WHATWG parse, real loopback-name
// and ipaddr/isBlockedIp classification. Only the OS resolver underneath it is
// stubbed, so the guard sees the DNS SHAPE a real Atlas cluster produces rather
// than a shape a mock asserted into existence.
// ─────────────────────────────────────────────────────────────────────────────

type LookupResult = Array<{ address: string; family: number }>;
type SrvRecord = { name: string; port: number; priority: number; weight: number };

const lookupMock = jestEsm.fn<(hostname: string, options?: unknown) => Promise<LookupResult>>();
const resolveSrvMock = jestEsm.fn<(name: string) => Promise<SrvRecord[]>>();

// Mocking the RESOLVER (not the guard primitive) is the whole point: shared-dto's
// `assertPublicUrlAsync` imports `lookup` from here, so stubbing this module keeps
// every line of the real guard in play while making DNS deterministic.
jestEsm.unstable_mockModule('node:dns/promises', () => ({
  lookup: lookupMock,
  resolveSrv: resolveSrvMock,
  default: { lookup: lookupMock, resolveSrv: resolveSrvMock },
}));

const isDeployedEnvMock = jestEsm.fn<() => boolean>().mockReturnValue(true);
jestEsm.unstable_mockModule('../../shared/config/isDeployedEnv.js', () => ({
  isDeployedEnv: isDeployedEnvMock,
}));

const { CredentialSsrfGuardService } = await import('./credentialSsrfGuard.service.js');
const { GenericHttpTokenService } = await import('./genericHttpToken.service.js');
const { TransientMintError } = await import('../internal/mintErrorClassifier.js');
const { assertPublicUrlAsync } = await import('@kineticflux/shared-dto/network');

const HOST_NOT_ALLOWED_MESSAGE = 'host not allowed (resolves to private/loopback/metadata address)';
const NOT_A_VALID_URL_MESSAGE = 'not a valid URL';

function responseBody(err: unknown): Record<string, unknown> {
  expect(err).toBeInstanceOf(BadRequestException);
  return (err as BadRequestException).getResponse() as Record<string, unknown>;
}

function enotfound(hostname: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
  err.code = 'ENOTFOUND';
  return err;
}

/**
 * The DNS shape of a real MongoDB Atlas `mongodb+srv://` cluster:
 *   - the SEED name has SRV + TXT records and NO A/AAAA — `dns.lookup` ENOTFOUNDs;
 *   - `_mongodb._tcp.<seed>` returns the shard hostnames the driver actually dials;
 *   - each shard hostname has ordinary public A records.
 * `zone` maps every OTHER hostname the test wants to exist.
 */
function stubAtlas(seed: string, targets: string[], zone: Record<string, string[]> = {}): void {
  const targetAddresses = Object.fromEntries(targets.map((t) => [t, ['3.220.11.5']]));
  const table: Record<string, string[]> = { ...targetAddresses, ...zone };
  lookupMock.mockImplementation((hostname: string) => {
    const addresses = table[hostname];
    if (!addresses) return Promise.reject(enotfound(hostname));
    return Promise.resolve(addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
  });
  resolveSrvMock.mockImplementation((name: string) => {
    if (name !== `_mongodb._tcp.${seed}`) return Promise.reject(enotfound(name));
    return Promise.resolve(targets.map((t) => ({ name: t, port: 27017, priority: 0, weight: 0 })));
  });
}

describe('CredentialSsrfGuardService against the REAL assertPublicUrlAsync', () => {
  let service: InstanceType<typeof CredentialSsrfGuardService>;

  beforeEach(() => {
    jest.clearAllMocks();
    isDeployedEnvMock.mockReturnValue(true);
    lookupMock.mockImplementation((hostname: string) => Promise.reject(enotfound(hostname)));
    resolveSrvMock.mockImplementation((name: string) => Promise.reject(enotfound(name)));
    service = new CredentialSsrfGuardService();
  });

  // ─── F0: the premise, stated as a test ────────────────────────────────────
  describe('the Atlas DNS shape this guard has to survive', () => {
    it('an Atlas seed has no A/AAAA record, so the real assertPublicUrlAsync rejects it', async () => {
      stubAtlas('cluster0.ab1cd.mongodb.net', ['ac-shard-00-00.ab1cd.mongodb.net']);
      await expect(assertPublicUrlAsync('https://cluster0.ab1cd.mongodb.net', 'connectionString')).rejects.toThrow('connectionString: host not allowed');
    });
  });

  // ─── F1: mongodb+srv:// seed must not be A/AAAA-gated ─────────────────────
  describe('F1 — mongodb+srv:// seed is validated by shape, its SRV TARGETS by DNS', () => {
    it('accepts a legitimate Atlas URI whose seed has no A/AAAA but whose SRV targets are public', async () => {
      stubAtlas('cluster0.ab1cd.mongodb.net', ['ac-shard-00-00.ab1cd.mongodb.net', 'ac-shard-00-01.ab1cd.mongodb.net']);

      await expect(service.enforceSchemaRegisteredUrlSsrfGuard('mongodb', { connectionString: 'mongodb+srv://user:pw@cluster0.ab1cd.mongodb.net/app?retryWrites=true' })).resolves.toBeUndefined();
    });

    it('still rejects when an SRV target resolves to a private address', async () => {
      stubAtlas('cluster0.ab1cd.mongodb.net', ['ac-shard-00-00.ab1cd.mongodb.net', 'ac-shard-00-01.ab1cd.mongodb.net'], {
        'ac-shard-00-01.ab1cd.mongodb.net': ['10.0.0.7'],
      });

      const err = await service.enforceSchemaRegisteredUrlSsrfGuard('mongodb', { connectionString: 'mongodb+srv://cluster0.ab1cd.mongodb.net/app' }).catch((e: unknown) => e);
      expect(responseBody(err)).toMatchObject({ message: HOST_NOT_ALLOWED_MESSAGE, code: 'CONNECTOR_HOST_NOT_ALLOWED' });
    });

    it('still rejects when an SRV target points at the cloud metadata address', async () => {
      stubAtlas('cluster0.ab1cd.mongodb.net', ['ac-shard-00-00.ab1cd.mongodb.net'], {
        'ac-shard-00-00.ab1cd.mongodb.net': ['169.254.169.254'],
      });

      await expect(service.enforceMongoConnectionStringSsrfGuard('mongodb+srv://cluster0.ab1cd.mongodb.net/app')).rejects.toBeInstanceOf(BadRequestException);
    });

    it('still rejects when an SRV target itself does not resolve (the DIALLED host stays fail-closed)', async () => {
      stubAtlas('cluster0.ab1cd.mongodb.net', ['ghost.ab1cd.mongodb.net'], {});
      // `stubAtlas` seeds targets as resolvable; override to make this one vanish.
      lookupMock.mockImplementation((hostname: string) => Promise.reject(enotfound(hostname)));

      await expect(service.enforceMongoConnectionStringSsrfGuard('mongodb+srv://cluster0.ab1cd.mongodb.net/app')).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects a +srv seed that is a literal private IP, without resolving anything', async () => {
      const err = await service.enforceMongoConnectionStringSsrfGuard('mongodb+srv://10.0.0.1/app').catch((e: unknown) => e);

      expect(responseBody(err)).toMatchObject({ message: HOST_NOT_ALLOWED_MESSAGE, code: 'CONNECTOR_HOST_NOT_ALLOWED' });
      // The literal-IP verdict is decided by shape alone — no DNS query is issued,
      // so a hostile resolver has nothing to answer.
      expect(lookupMock).not.toHaveBeenCalled();
      expect(resolveSrvMock).not.toHaveBeenCalled();
    });

    it.each(['169.254.169.254', '127.0.0.1', '[::1]', '0x7f.1'])('rejects a +srv seed that is the literal %s', async (seed) => {
      await expect(service.enforceMongoConnectionStringSsrfGuard(`mongodb+srv://${seed}/app`)).rejects.toBeInstanceOf(BadRequestException);
      expect(resolveSrvMock).not.toHaveBeenCalled();
    });

    it.each(['localhost', 'db.localhost', 'localhost.localdomain'])('rejects the loopback NAME %s as a +srv seed (preflight kept)', async (seed) => {
      await expect(service.enforceMongoConnectionStringSsrfGuard(`mongodb+srv://${seed}/app`)).rejects.toBeInstanceOf(BadRequestException);
      expect(resolveSrvMock).not.toHaveBeenCalled();
    });

    it('rejects a +srv URI whose SRV lookup fails entirely (unresolvable SRV name)', async () => {
      // Seed passes the shape check; `_mongodb._tcp.<seed>` does not exist.
      const err = await service.enforceMongoConnectionStringSsrfGuard('mongodb+srv://nosuch.example.com/app').catch((e: unknown) => e);
      expect(responseBody(err)).toMatchObject({ message: HOST_NOT_ALLOWED_MESSAGE, code: 'CONNECTOR_HOST_NOT_ALLOWED' });
    });

    it('rejects a +srv URI with zero SRV targets (nothing was validated, so nothing is trusted)', async () => {
      resolveSrvMock.mockResolvedValue([]);
      await expect(service.enforceMongoConnectionStringSsrfGuard('mongodb+srv://cluster0.ab1cd.mongodb.net/app')).rejects.toBeInstanceOf(BadRequestException);
    });

    // NEGATIVE CONTROL for the F1 relaxation: the carve-out is scoped to `+srv`
    // ONLY. A plain `mongodb://` seed IS the host the driver dials, so an
    // unresolvable one must keep failing closed exactly as before.
    it('keeps plain mongodb:// hosts DNS-gated — an unresolvable seed is still rejected', async () => {
      await expect(service.enforceMongoConnectionStringSsrfGuard('mongodb://unresolvable.example.com:27017/app')).rejects.toBeInstanceOf(BadRequestException);
      expect(resolveSrvMock).not.toHaveBeenCalled();
    });

    it('accepts a plain mongodb:// replica-set list whose every member resolves public', async () => {
      lookupMock.mockResolvedValue([{ address: '93.184.216.9', family: 4 }]);
      await expect(service.enforceMongoConnectionStringSsrfGuard('mongodb://a.example.com:27017,b.example.com:27017/app')).resolves.toBeUndefined();
      expect(lookupMock).toHaveBeenCalledTimes(2);
    });

    it('rejects a plain mongodb:// replica-set list when ANY member resolves private', async () => {
      lookupMock.mockImplementation((hostname: string) => Promise.resolve(hostname === 'b.example.com' ? [{ address: '192.168.1.4', family: 4 }] : [{ address: '93.184.216.9', family: 4 }]));
      await expect(service.enforceMongoConnectionStringSsrfGuard('mongodb://a.example.com:27017,b.example.com:27017/app')).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  // ─── F2: constructed-host label injection ─────────────────────────────────
  describe('F2 — constructed vendor hosts regex-check the tenant label first', () => {
    const CONSTRUCTED: Array<[vendor: string, field: string, host: (label: string) => string]> = [
      ['freshdesk', 'subdomain', (l) => `${l}.freshdesk.com`],
      ['freshservice', 'domain', (l) => `${l}.freshservice.com`],
      ['servicenow', 'instance', (l) => `${l}.service-now.com`],
      ['chargebee', 'site', (l) => `${l}.chargebee.com`],
      ['maxio', 'subdomain', (l) => `${l}.chargify.com`],
      ['wufoo', 'subdomain', (l) => `${l}.wufoo.com`],
      // ssrf-1: workable + onelogin route through the SAME canonical helper as the
      // six vendors above (was a bespoke, looser inline regex). Driving them through
      // this shared battery proves an injection label is rejected on the REAL path.
      ['workable', 'subdomain', (l) => `${l}.workable.com`],
      ['onelogin', 'subdomain', (l) => `${l}.onelogin.com`],
      ['zendesk', 'subdomain', (l) => `${l}.zendesk.com`],
      ['azure-blob', 'accountName', (l) => `${l}.blob.core.windows.net`],
    ];

    it.each(CONSTRUCTED)('%s rejects a label that breaks out of the vendor suffix via "#"', async (vendor, field) => {
      // `evil.example.com` resolves PUBLIC, so the DNS check cannot save us: with
      // no format pre-check the guard validates `evil.example.com` and returns OK
      // while the raw label travels downstream to the runner.
      lookupMock.mockResolvedValue([{ address: '93.184.216.10', family: 4 }]);

      await expect(service.enforceSchemaRegisteredUrlSsrfGuard(vendor, { [field]: 'evil.example.com#' })).rejects.toBeInstanceOf(BadRequestException);
    });

    it.each(CONSTRUCTED)('%s rejects labels carrying "/", "?", ":", "@" or a dot', async (vendor, field) => {
      lookupMock.mockResolvedValue([{ address: '93.184.216.10', family: 4 }]);

      for (const label of ['evil.example.com/', 'evil.example.com?', 'evil.example.com:8080', 'user@evil.example.com', 'nested.label']) {
        await expect(service.enforceSchemaRegisteredUrlSsrfGuard(vendor, { [field]: label })).rejects.toBeInstanceOf(BadRequestException);
      }
    });

    // NEGATIVE CONTROL: the format check must not reject the values these vendors
    // actually issue, or the fix trades a defence-in-depth gap for an outage.
    it.each(CONSTRUCTED)('%s accepts a normal tenant label that resolves public', async (vendor, field, host) => {
      const label = vendor === 'azure-blob' ? 'acmestorage01' : 'acme-corp1';
      lookupMock.mockImplementation((hostname: string) => (hostname === host(label) ? Promise.resolve([{ address: '93.184.216.10', family: 4 }]) : Promise.reject(enotfound(hostname))));

      await expect(service.enforceSchemaRegisteredUrlSsrfGuard(vendor, { [field]: label })).resolves.toBeUndefined();
    });

    it.each(CONSTRUCTED)('%s still rejects a well-formed label whose constructed host resolves private', async (vendor, field) => {
      const label = vendor === 'azure-blob' ? 'acmestorage01' : 'acme-corp1';
      lookupMock.mockResolvedValue([{ address: '10.1.2.3', family: 4 }]);

      const err = await service.enforceSchemaRegisteredUrlSsrfGuard(vendor, { [field]: label }).catch((e: unknown) => e);
      expect(responseBody(err)).toMatchObject({ code: 'CONNECTOR_HOST_NOT_ALLOWED' });
    });

    it('azure-blob enforces the Azure storage-account charset, not the generic label charset', async () => {
      lookupMock.mockResolvedValue([{ address: '93.184.216.10', family: 4 }]);
      // Hyphens and uppercase are legal DNS labels but illegal storage-account
      // names; svc must match runner's `assertAzureAccountName` exactly.
      await expect(service.enforceSchemaRegisteredUrlSsrfGuard('azure-blob', { accountName: 'acme-storage' })).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.enforceSchemaRegisteredUrlSsrfGuard('azure-blob', { accountName: 'AcmeStorage' })).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.enforceSchemaRegisteredUrlSsrfGuard('azure-blob', { accountName: 'ab' })).rejects.toBeInstanceOf(BadRequestException);
    });

    it('leaves an absent label to the schema validator', async () => {
      await expect(service.enforceSchemaRegisteredUrlSsrfGuard('freshdesk', { apiKey: 'k' })).resolves.toBeUndefined();
      expect(lookupMock).not.toHaveBeenCalled();
    });
  });

  // ─── ssrf-1: onelogin & workable use the CANONICAL subdomain rule ─────────
  // These are the cases the OLD bespoke inline regexes got wrong: workable's
  // `/^[a-z0-9][a-z0-9-]*$/i` accepted a TRAILING hyphen and had NO length bound;
  // onelogin's `…|^[a-z0-9]{2}$` rejected a SINGLE-char label the runner's
  // `assertConnectorSubdomain` (SUBDOMAIN_RE) accepts. Mirroring the runner
  // byte-for-byte means: trailing-hyphen + over-length REJECTED, single-char
  // ACCEPTED, for BOTH vendors.
  describe('ssrf-1 — onelogin/workable mirror runner assertConnectorSubdomain byte-for-byte', () => {
    const CANON: Array<[vendor: string, host: (l: string) => string]> = [
      ['onelogin', (l) => `${l}.onelogin.com`],
      ['workable', (l) => `${l}.workable.com`],
    ];

    it.each(CANON)('%s rejects a TRAILING-hyphen label (canonical rule, looser bespoke regex accepted it)', async (vendor) => {
      // A public resolution would MASK a format miss — the format check, not DNS,
      // must reject this.
      lookupMock.mockResolvedValue([{ address: '93.184.216.10', family: 4 }]);
      const err = await service.enforceSchemaRegisteredUrlSsrfGuard(vendor, { subdomain: 'acme-' }).catch((e: unknown) => e);
      expect(responseBody(err)).toMatchObject({ code: 'INVALID_CONNECTOR_HOST_LABEL' });
      expect(lookupMock).not.toHaveBeenCalled();
    });

    it.each(CANON)('%s rejects an OVER-LENGTH label > 63 chars (canonical rule bounds length)', async (vendor) => {
      lookupMock.mockResolvedValue([{ address: '93.184.216.10', family: 4 }]);
      const tooLong = 'a'.repeat(64);
      const err = await service.enforceSchemaRegisteredUrlSsrfGuard(vendor, { subdomain: tooLong }).catch((e: unknown) => e);
      expect(responseBody(err)).toMatchObject({ code: 'INVALID_CONNECTOR_HOST_LABEL' });
      expect(lookupMock).not.toHaveBeenCalled();
    });

    it.each(CANON)('%s ACCEPTS a single-char label (runner assertConnectorSubdomain accepts it — svc must not be stricter)', async (vendor, host) => {
      lookupMock.mockImplementation((hostname: string) => (hostname === host('a') ? Promise.resolve([{ address: '93.184.216.10', family: 4 }]) : Promise.reject(enotfound(hostname))));
      await expect(service.enforceSchemaRegisteredUrlSsrfGuard(vendor, { subdomain: 'a' })).resolves.toBeUndefined();
      // Proves the label reached the DNS-resolving guard on the CONSTRUCTED host.
      expect(lookupMock).toHaveBeenCalledWith(host('a'), expect.anything());
    });

    it.each(CANON)('%s guards the FULLY-QUALIFIED constructed host, rejecting a well-formed label that resolves private', async (vendor) => {
      lookupMock.mockResolvedValue([{ address: '10.1.2.3', family: 4 }]);
      const err = await service.enforceSchemaRegisteredUrlSsrfGuard(vendor, { subdomain: 'acme-corp1' }).catch((e: unknown) => e);
      expect(responseBody(err)).toMatchObject({ code: 'CONNECTOR_HOST_NOT_ALLOWED' });
    });
  });

  // ─── ssrf-2: datadog gates `site` on the allowlist, dials api.${site} ─────
  // The runner (datadog/_shared.ts assertDatadogSite) gates the tenant-supplied
  // `site` on a CLOSED allowlist and then builds https://api.${site}. svc must
  // mirror BOTH: reject a site off the allowlist, and DNS-guard `api.${site}` —
  // NOT the bare `site` (which nobody dials).
  describe('ssrf-2 — datadog site allowlist + api.${site} dial mirror the runner', () => {
    it.each(['evil.example.com', 'evil.example.com#', 'datadoghq.com.evil.com', 'notdatadog.com', 'localhost', '169.254.169.254'])('rejects a site off the allowlist: %j (no DNS query issued)', async (site) => {
      lookupMock.mockResolvedValue([{ address: '93.184.216.10', family: 4 }]);
      const err = await service.enforceSchemaRegisteredUrlSsrfGuard('datadog', { site }).catch((e: unknown) => e);
      expect(responseBody(err)).toMatchObject({ code: 'INVALID_DATADOG_SITE' });
      // Allowlist reject is decided by the string alone — the guard never dials.
      expect(lookupMock).not.toHaveBeenCalled();
    });

    it.each(['datadoghq.com', 'datadoghq.eu', 'us3.datadoghq.com', 'us5.datadoghq.com', 'ap1.datadoghq.com', 'ap2.datadoghq.com', 'uk1.datadoghq.com', 'ddog-gov.com', 'us2.ddog-gov.com'])(
      'accepts an allowlisted site %j and guards api.${site}',
      async (site) => {
        lookupMock.mockImplementation((hostname: string) => (hostname === `api.${site}` ? Promise.resolve([{ address: '93.184.216.10', family: 4 }]) : Promise.reject(enotfound(hostname))));
        await expect(service.enforceSchemaRegisteredUrlSsrfGuard('datadog', { site })).resolves.toBeUndefined();
        // The DIALLED host is api.${site}, NOT the bare site.
        expect(lookupMock).toHaveBeenCalledWith(`api.${site}`, expect.anything());
      },
    );

    it('knows every site that the installed runner offers (runner-058-06)', async () => {
      const sitesIn = (err: unknown): string[] => (/\b(?:Allowed values: |Datadog site \()([^)]*?)\)?\.$/.exec((err as Error).message)?.[1] ?? '').split(', ').sort();
      // Loaded here, after the mocks above.
      const { datadogCredentialSchema } = await import('@kineticflux/runner/credentials');
      // Not among the exports of the package, therefore by its path.
      const { assertDatadogSite } = (await import(join(process.cwd(), 'node_modules/@kineticflux/runner/dist/connectors/datadog/_shared.js'))) as { assertDatadogSite: (site: string) => void };
      const refusal = await Promise.resolve()
        .then(() => assertDatadogSite('evil.invalid'))
        .catch((e: unknown) => e);
      const ofRunner = sitesIn(refusal);
      const ofSvc = sitesIn(await service.enforceSchemaRegisteredUrlSsrfGuard('datadog', { site: 'evil.invalid' }).catch((e: unknown) => e));
      expect(ofRunner).toContain('datadoghq.com');
      expect(ofSvc).toEqual(expect.arrayContaining(ofRunner));
      // Since the runner's form offers them as a list, svc may not know more either.
      const offered = (datadogCredentialSchema as CredentialSchemaDTO).fields.find((f) => f.key === 'site')?.options;
      if (offered) expect(ofSvc).toEqual(offered.map((o) => o.value).sort());
    });

    it('accepts an allowlisted site case-insensitively (DNS is case-insensitive) and dials the normalised api host', async () => {
      lookupMock.mockImplementation((hostname: string) => (hostname === 'api.datadoghq.com' ? Promise.resolve([{ address: '93.184.216.10', family: 4 }]) : Promise.reject(enotfound(hostname))));
      await expect(service.enforceSchemaRegisteredUrlSsrfGuard('datadog', { site: 'DataDogHQ.CoM' })).resolves.toBeUndefined();
      expect(lookupMock).toHaveBeenCalledWith('api.datadoghq.com', expect.anything());
    });

    it('rejects an allowlisted site whose api.${site} resolves to a private address', async () => {
      lookupMock.mockResolvedValue([{ address: '169.254.169.254', family: 4 }]);
      const err = await service.enforceSchemaRegisteredUrlSsrfGuard('datadog', { site: 'datadoghq.com' }).catch((e: unknown) => e);
      expect(responseBody(err)).toMatchObject({ code: 'CONNECTOR_HOST_NOT_ALLOWED' });
      expect(lookupMock).toHaveBeenCalledWith('api.datadoghq.com', expect.anything());
    });

    it('leaves an absent site to the schema validator', async () => {
      await expect(service.enforceSchemaRegisteredUrlSsrfGuard('datadog', { apiKey: 'k' })).resolves.toBeUndefined();
      expect(lookupMock).not.toHaveBeenCalled();
    });
  });

  // ─── F3: malformed URL is not the same answer as a blocked host ───────────
  describe('F3 — a pre-DNS syntax failure reports itself, DNS outcomes stay indistinguishable', () => {
    // CONTRACT TEST, pinned against the real shared-dto function. The guard has to
    // message-match to tell the two apart (shared-dto throws a bare `Error` with no
    // type or marker), so this is the assertion that fails first if shared-dto ever
    // rewords either message.
    it('shared-dto distinguishes the two failures by message, and only by message', async () => {
      await expect(assertPublicUrlAsync('http://', 'baseUrl')).rejects.toThrow(new Error('baseUrl: not a valid URL'));
      await expect(assertPublicUrlAsync('https://10.0.0.1/', 'baseUrl')).rejects.toThrow(new Error('baseUrl: host not allowed'));
      await expect(assertPublicUrlAsync('ftp://example.com/', 'baseUrl')).rejects.toThrow(new Error('baseUrl: host not allowed'));
    });

    it('reports a syntactically invalid URL as such', async () => {
      const err = await service.enforceUrlSsrfGuard('http://', 'baseUrl', 'Elasticsearch').catch((e: unknown) => e);
      const body = responseBody(err);
      expect(body.message).toBe(NOT_A_VALID_URL_MESSAGE);
      // The CODE is unchanged on purpose: the runner keys off it to classify the
      // failure as a permanent, non-retryable connector misconfiguration, which a
      // malformed URL also is.
      expect(body.code).toBe('CONNECTOR_HOST_NOT_ALLOWED');
      expect((body.errors as Array<{ property: string }>)[0].property).toBe('baseUrl');
    });

    it('reports a host field whose interpolated URL cannot be parsed as such', async () => {
      const err = await service.enforceHostSsrfGuard('exa mple.com', 'Okta').catch((e: unknown) => e);
      expect(responseBody(err).message).toBe(NOT_A_VALID_URL_MESSAGE);
    });

    // THE anti-oracle control. A blocked address and a host that does not exist must
    // stay one indistinguishable answer, or the guard becomes an internal-DNS
    // enumeration oracle. A resolver that does not answer says nothing about the host
    // and has an answer of its own, below.
    it.each([
      ['a private address', 'https://private.example.com/', () => lookupMock.mockResolvedValue([{ address: '10.0.0.5', family: 4 }])],
      ['a host that does not exist', 'https://nosuch.example.com/', () => lookupMock.mockImplementation((h: string) => Promise.reject(enotfound(h)))],
      ['a disallowed scheme', 'ftp://example.com/', () => lookupMock.mockResolvedValue([{ address: '93.184.216.1', family: 4 }])],
      ['embedded userinfo', 'https://u:p@example.com/', () => lookupMock.mockResolvedValue([{ address: '93.184.216.1', family: 4 }])],
      ['the loopback name', 'https://localhost/', () => lookupMock.mockResolvedValue([{ address: '93.184.216.1', family: 4 }])],
    ])('gives the same answer for %s', async (_label, url, arrange) => {
      arrange();
      const err = await service.enforceUrlSsrfGuard(url, 'baseUrl', 'Elasticsearch').catch((e: unknown) => e);
      const body = responseBody(err);
      expect(body.message).toBe(HOST_NOT_ALLOWED_MESSAGE);
      expect(body.code).toBe('CONNECTOR_HOST_NOT_ALLOWED');
    });
  });

  describe('DNS that does not answer for a moment is temporary (svc-1007-03)', () => {
    const failsWith = (code: string) => () => Promise.reject(Object.assign(new Error(`dns ${code}`), { code }));
    const caught = (p: Promise<unknown>) =>
      p.then(
        () => undefined,
        (e: unknown) => e,
      );
    const tokenUrl = 'https://auth.internal.example.com/token';
    const guard = () => caught(service.enforceSchemaRegisteredUrlSsrfGuard('generic_http', { tokenUrl }));
    const mint = () => caught(new GenericHttpTokenService().mintClientCredentials({ clientId: 'a', clientSecret: 'b', tokenUrl }));

    beforeEach(() => jest.spyOn(Logger.prototype, 'warn').mockImplementation());
    afterEach(() => {
      jest.restoreAllMocks();
      jest.useRealTimers();
    });

    const expectTemporary = (err: unknown) => {
      expect(err).toBeInstanceOf(ServiceUnavailableException);
      expect((err as ServiceUnavailableException).getResponse()).toMatchObject({ code: 'CONNECTOR_DNS_UNAVAILABLE' });
      expect(JSON.stringify((err as ServiceUnavailableException).getResponse())).not.toContain('example.com');
    };

    it.each([
      ['a token URL', () => guard()],
      ['a host', () => caught(service.enforceSchemaRegisteredUrlSsrfGuard('postgres', { host: 'db.example.com' }))],
      ['a broker', () => caught(service.enforceKafkaBrokersSsrfGuard('b1.example.com:9092'))],
      ['a MongoDB host', () => caught(service.enforceMongoConnectionStringSsrfGuard('mongodb://db.example.com/app'))],
    ])('%s', async (_name, run) => {
      lookupMock.mockImplementation(failsWith('EAI_AGAIN'));
      expectTemporary(await run());
    });

    it.each(['ETIMEOUT', 'ESERVFAIL', 'ECONNREFUSED'])('the SRV record of MongoDB: %s', async (code) => {
      resolveSrvMock.mockImplementation(failsWith(code));
      expectTemporary(await caught(service.enforceMongoConnectionStringSsrfGuard('mongodb+srv://cluster0.example.com/app')));
    });

    it('a lookup that never ends', async () => {
      jest.useFakeTimers();
      lookupMock.mockImplementation(() => new Promise(() => undefined));
      const result = guard();
      await jest.advanceTimersByTimeAsync(10_000);
      expectTemporary(await result);
    });

    it('one look is enough', async () => {
      lookupMock.mockImplementationOnce(failsWith('EAI_AGAIN')).mockResolvedValue([{ address: '10.0.0.7', family: 4 }]);
      expectTemporary(await guard());
      expect(lookupMock).toHaveBeenCalledTimes(1);
    });

    it('the token service decides the same, and does not tell a private address from a name that does not exist', async () => {
      lookupMock.mockImplementation(failsWith('EAI_AGAIN'));
      expect(await mint()).toBeInstanceOf(TransientMintError);

      const answers: unknown[] = [];
      for (const lookup of [failsWith('ENOTFOUND'), () => Promise.resolve([{ address: '10.0.0.7', family: 4 }])]) {
        lookupMock.mockImplementation(lookup);
        const [guarded, minted] = [await guard(), await mint()];
        expect(minted).toBeInstanceOf(BadRequestException);
        answers.push([responseBody(guarded), responseBody(minted)]);
      }
      expect(answers[0]).toEqual(answers[1]);
    });
  });

  // ─── F4: kafka broker list fails closed on unparseable tokens ─────────────
  describe('F4 — an unparseable kafka broker list is rejected, not skipped', () => {
    it.each([',', ' , ', '  ', ',,,', 'broker.example.com:9092,'])('rejects %j', async (brokers) => {
      lookupMock.mockResolvedValue([{ address: '93.184.216.1', family: 4 }]);
      const err = await service.enforceKafkaBrokersSsrfGuard(brokers).catch((e: unknown) => e);
      expect(responseBody(err)).toMatchObject({ message: 'Invalid Kafka credentials' });
    });

    it('rejects a blank-token list through the schema dispatcher too (KAFKA_SASL bypasses the DTO check)', async () => {
      await expect(service.enforceSchemaRegisteredUrlSsrfGuard('kafka', { brokers: ',' })).rejects.toBeInstanceOf(BadRequestException);
    });

    it('accepts a well-formed broker list whose every host resolves public', async () => {
      lookupMock.mockResolvedValue([{ address: '93.184.216.1', family: 4 }]);
      await expect(service.enforceKafkaBrokersSsrfGuard('b1.example.com:9092,b2.example.com:9092')).resolves.toBeUndefined();
      expect(lookupMock).toHaveBeenCalledTimes(2);
    });

    it('leaves an absent brokers field to the schema validator', async () => {
      await expect(service.enforceKafkaBrokersSsrfGuard(undefined)).resolves.toBeUndefined();
      await expect(service.enforceKafkaBrokersSsrfGuard('')).resolves.toBeUndefined();
    });
  });

  // ─── F5: the three public entry points share one error contract ───────────
  describe('F5 — the folded helper keeps one error contract across all three entry points', () => {
    it.each([
      ['enforceSftpHostSsrfGuard', (s: InstanceType<typeof CredentialSsrfGuardService>) => s.enforceSftpHostSsrfGuard('private.example.com'), 'host'],
      ['enforceHostSsrfGuard', (s: InstanceType<typeof CredentialSsrfGuardService>) => s.enforceHostSsrfGuard('private.example.com', 'Redis'), 'host'],
      ['enforceUrlSsrfGuard', (s: InstanceType<typeof CredentialSsrfGuardService>) => s.enforceUrlSsrfGuard('https://private.example.com/', 'baseUrl', 'Elasticsearch'), 'baseUrl'],
    ])('%s emits message + code + errors[0] in the same shape', async (_name, invoke, property) => {
      lookupMock.mockResolvedValue([{ address: '10.0.0.9', family: 4 }]);

      const body = responseBody(await invoke(service).catch((e: unknown) => e));
      expect(body.message).toBe(HOST_NOT_ALLOWED_MESSAGE);
      expect(body.code).toBe('CONNECTOR_HOST_NOT_ALLOWED');
      const errors = body.errors as Array<{ property: string; constraints: Record<string, string> }>;
      expect(errors).toHaveLength(1);
      expect(errors[0].property).toBe(property);
      expect(errors[0].constraints.ssrf).toBe(`${property} must not resolve to a loopback / private / link-local / metadata address`);
    });

    it('all three still no-op in a non-deployed env', async () => {
      isDeployedEnvMock.mockReturnValue(false);
      lookupMock.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);

      await expect(service.enforceSftpHostSsrfGuard('localhost')).resolves.toBeUndefined();
      await expect(service.enforceHostSsrfGuard('localhost', 'Redis')).resolves.toBeUndefined();
      await expect(service.enforceUrlSsrfGuard('http://localhost:9200/', 'baseUrl', 'Elasticsearch')).resolves.toBeUndefined();
      expect(lookupMock).not.toHaveBeenCalled();
    });
  });
});
