/**
 * ConnectorInstanceInternalService.resolveCredentialsEnvelopeForRun — real-PG
 * integration proof of the G2 IDOR run→org binding (roulette J-F1).
 *
 * The runner-facing endpoint GET /internal/connector-instances/:id/resolved-credentials
 * derives the tenant org from the CURRENTLY-EXECUTING run (the X-KF-Run-Id header),
 * NOT from the connector instance. `resolveCredentialsEnvelopeForRun` is the method
 * that enforces that anchor: it looks up the FlowRun named by `flowRunId`, reads its
 * `organizationId`, and hands THAT org to the org-scoped instance lookup. This is the
 * security invariant that stops a compromised runner (or a leaked SVC_INTERNAL_TOKEN)
 * from resolving a DIFFERENT org's Vault-backed credentials by naming an arbitrary
 * instance id.
 *
 * Its structural twin `AdpProxyService.executeForRun` already has a real-DB proof
 * (adpProxy.crossOrgBootstrap.int-spec.ts). This method had NONE at any layer, so a
 * regression in either half of the binding — dropping the `@cross-org` marker off the
 * run lookup (500s every connector-using run in dev/staging under the org-filter
 * guard) or deriving the org from anywhere but the run (re-opens the IDOR) — would
 * ship silently. This spec closes that gap.
 *
 * It stands up the REAL service (real repos, both the default and 'read' DataSources,
 * the dev MissingOrgFilterGuard installed on both — exactly what app boot does in
 * dev/CI/staging) and drives `resolveCredentialsEnvelopeForRun` end to end against a
 * vault-less `generic_http` / authType=NONE instance, so no Vault/SecretRef round-trip
 * is needed and the run→org binding is the only thing under test. The Vault/token
 * collaborators are stubbed because the NONE fast-path never reaches them; the repos
 * and the guard are REAL because they are the binding.
 *
 * Run via `npm run test:int`.
 */
import { config as loadEnv } from 'dotenv';
loadEnv();

import { HttpException, type Provider } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Connector, ConnectorAuthTypeENUM, ConnectorCategoryENUM, ConnectorInstance, ConnectorStatusENUM, Flow, FlowRun, Organization, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../app.module.js';
import { installMissingOrgFilterGuard, MissingOrgFilterError } from '../../assist/guards/missing-org-filter.guard.js';
import { VaultClient } from '../../secretRefs/services/vault.client.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { ConnectorRegistryService } from '../services/connectorRegistry.service.js';
import { CredentialSsrfGuardService } from '../services/credentialSsrfGuard.service.js';
import { MarketoTokenService } from '../services/marketoToken.service.js';
import { PaypalTokenService } from '../services/paypalToken.service.js';
import { SfmcTokenService } from '../services/sfmcToken.service.js';
import { SalesforceTokenService } from '../services/salesforceToken.service.js';
import { PaylocityTokenService } from '../services/paylocityToken.service.js';
import { CventTokenService } from '../services/cventToken.service.js';
import { CoupaTokenService } from '../services/coupaToken.service.js';
import { DomoTokenService } from '../services/domoToken.service.js';
import { SugarcrmTokenService } from '../services/sugarcrmToken.service.js';
import { ZoominfoTokenService } from '../services/zoominfoToken.service.js';
import { AnaplanTokenService } from '../services/anaplanToken.service.js';
import { OneloginTokenService } from '../services/oneloginToken.service.js';
import { MicrosoftTokenService } from '../services/microsoftToken.service.js';
import { GenericHttpTokenService } from '../services/genericHttpToken.service.js';
import { GoogleTokenService } from '../services/googleToken.service.js';
import { JiraTokenService } from '../services/jiraToken.service.js';
import { QuickbooksTokenService } from '../services/quickbooksToken.service.js';
import { ZoomTokenService } from '../services/zoomToken.service.js';
import { XeroTokenService } from '../services/xeroToken.service.js';
import { ZohoTokenService } from '../services/zohoToken.service.js';
import { YotpoTokenService } from '../services/yotpoToken.service.js';
import { ShopwareTokenService } from '../services/shopwareToken.service.js';
import { ClientCredentialsTokenService } from '../services/clientCredentialsToken.service.js';
import { GustoTokenService } from '../services/gustoToken.service.js';
import { SquareTokenService } from '../services/squareToken.service.js';
import { OauthRefreshTokenService } from '../services/oauthRefreshToken.service.js';
import { ConnectorRefreshLeaseService } from './credentials/refreshLease.service.js';
import { RotatedSecretStore } from './credentials/rotatedSecret.store.js';
import { ConnectorInstanceInternalService } from './connectorInstanceInternal.service.js';

const dbCfg = {
  type: 'postgres' as const,
  host: process.env.DB_HOST ?? 'localhost',
  port: Number(process.env.DB_PORT ?? 5432),
  username: process.env.DB_USER ?? 'postgres',
  password: process.env.DB_PASSWORD ?? 'postgres',
  database: process.env.DB_NAME ?? 'kineticflux_svc_test',
  entities: ENTITIES,
  synchronize: false,
  logging: false,
};

// The token/vault collaborators are never reached on the generic_http/NONE
// fast-path (it returns before the SecretRef lookup and the refresh lease), so
// bare {} value-providers are sufficient — supplying them only satisfies Nest DI
// while keeping the run→org binding the sole thing exercised. The SSRF guard IS
// reached (guardEgress calls it for every arm), so it gets a real no-op — SSRF is
// covered elsewhere and is orthogonal to this binding.
const UNREACHED_COLLABORATOR_TOKENS = [
  VaultClient,
  SecretRefService,
  ConnectorRegistryService,
  MarketoTokenService,
  PaypalTokenService,
  SfmcTokenService,
  SalesforceTokenService,
  PaylocityTokenService,
  CventTokenService,
  CoupaTokenService,
  DomoTokenService,
  SugarcrmTokenService,
  ZoominfoTokenService,
  AnaplanTokenService,
  OneloginTokenService,
  MicrosoftTokenService,
  GenericHttpTokenService,
  GoogleTokenService,
  JiraTokenService,
  QuickbooksTokenService,
  ZoomTokenService,
  XeroTokenService,
  ZohoTokenService,
  YotpoTokenService,
  ShopwareTokenService,
  ClientCredentialsTokenService,
  GustoTokenService,
  SquareTokenService,
  OauthRefreshTokenService,
  ConnectorRefreshLeaseService,
  RotatedSecretStore,
];

const ssrfGuardStub: Pick<CredentialSsrfGuardService, 'enforceSchemaRegisteredUrlSsrfGuard'> = {
  enforceSchemaRegisteredUrlSsrfGuard: async (): Promise<void> => undefined,
};

interface RunFixture {
  orgId: string;
  flowId: string;
  flowRunId: string;
}

describe('ConnectorInstanceInternalService.resolveCredentialsEnvelopeForRun — G2 IDOR run→org binding (real DB, dev org-filter guard installed)', () => {
  let moduleRef: TestingModule;
  let svc: ConnectorInstanceInternalService;
  let orgRepo: Repository<Organization>;
  let flowRepo: Repository<Flow>;
  let flowRunRepo: Repository<FlowRun>;
  let instanceRepo: Repository<ConnectorInstance>;
  let connectorRepo: Repository<Connector>;

  // The globally-unique (UQ_connectors_vendor) generic_http catalog row is seeded
  // by the connector-catalog migration; reuse it rather than inserting a duplicate.
  let genericHttpConnectorId: string;
  let madeConnector = false;

  beforeAll(async () => {
    const providers: Provider[] = [ConnectorInstanceInternalService, { provide: CredentialSsrfGuardService, useValue: ssrfGuardStub }, ...UNREACHED_COLLABORATOR_TOKENS.map((token) => ({ provide: token, useValue: {} }))];

    moduleRef = await Test.createTestingModule({
      imports: [
        // Two connections + forFeature on both: the run lookup and the instance
        // lookup run on the 'read' replica; the replica-miss fallback in
        // resolveCredentialsEnvelopeForRun reads the default (primary) connection.
        TypeOrmModule.forRoot(dbCfg),
        TypeOrmModule.forRoot({ ...dbCfg, name: 'read' }),
        TypeOrmModule.forFeature(ENTITIES),
        TypeOrmModule.forFeature(ENTITIES, 'read'),
      ],
      providers,
    }).compile();

    svc = moduleRef.get(ConnectorInstanceInternalService);
    orgRepo = moduleRef.get(getRepositoryToken(Organization));
    flowRepo = moduleRef.get(getRepositoryToken(Flow));
    flowRunRepo = moduleRef.get(getRepositoryToken(FlowRun));
    instanceRepo = moduleRef.get(getRepositoryToken(ConnectorInstance));
    connectorRepo = moduleRef.get(getRepositoryToken(Connector));

    // Install the dev-only org-filter guard on BOTH DataSources — exactly what
    // app boot does in dev/CI/staging. The run lookup carries the `@cross-org`
    // marker; with the guard active this spec would CATCH its removal (the
    // flow_runs SELECT has no organizationId predicate and would throw).
    installMissingOrgFilterGuard(moduleRef.get<DataSource>(getDataSourceToken()));
    installMissingOrgFilterGuard(moduleRef.get<DataSource>(getDataSourceToken('read')));

    // The catalog is written when the app starts, so a database that was only migrated has none.
    const known = await connectorRepo.findOne({ where: { vendor: 'generic_http' } });
    const genericHttp =
      known ??
      (await connectorRepo.save({
        vendor: 'generic_http',
        displayName: 'generic_http',
        category: ConnectorCategoryENUM.OTHER,
        authType: ConnectorAuthTypeENUM.NONE,
        allowedAuthTypes: [ConnectorAuthTypeENUM.NONE],
        status: ConnectorStatusENUM.GA,
        icon: 'x',
      }));
    madeConnector = !known;
    genericHttpConnectorId = genericHttp.connectorId;
  }, 60000);

  afterAll(async () => {
    if (madeConnector) await connectorRepo.delete({ connectorId: genericHttpConnectorId });
    await moduleRef?.close();
  });

  async function seedOrgWithRun(tag: string): Promise<RunFixture> {
    const org = await orgRepo.save(orgRepo.create({ name: `${tag}-org`, slug: `${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` }));
    const flow = await flowRepo.save(flowRepo.create({ organizationId: org.organizationId, name: `${tag}-flow`, isActive: true }));
    const run = await flowRunRepo.save(
      flowRunRepo.create({
        organizationId: org.organizationId,
        flowId: flow.flowId,
        status: RunStatusENUM.RUNNING,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 3,
        autoRetry: true,
        inputs: {},
        flowSnapshot: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
      }),
    );
    return { orgId: org.organizationId, flowId: flow.flowId, flowRunId: run.flowRunId };
  }

  /**
   * A vault-less generic_http instance (authType left null → falls back to the
   * catalog connector's NONE authType). resolveCredentialsEnvelope short-circuits
   * to `{ creds: {} }` for this shape, so the run→org binding is exercised without
   * any Vault/SecretRef dependency.
   */
  async function seedGenericHttpInstance(orgId: string, tag: string): Promise<string> {
    const instance = await instanceRepo.save(
      instanceRepo.create({
        organizationId: orgId,
        connectorId: genericHttpConnectorId,
        name: `${tag}-http-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        authType: null,
        secretRefId: null,
        enabled: true,
        metadata: {},
      }),
    );
    return instance.connectorInstanceId;
  }

  async function teardownRun(fx: RunFixture): Promise<void> {
    await flowRunRepo.delete({ flowRunId: fx.flowRunId, organizationId: fx.orgId });
    await flowRepo.delete({ flowId: fx.flowId, organizationId: fx.orgId });
    await orgRepo.delete({ organizationId: fx.orgId });
  }

  async function teardownInstance(instanceId: string): Promise<void> {
    await instanceRepo.delete({ connectorInstanceId: instanceId });
  }

  /** Return the rejection reason, failing loudly if the promise resolves. */
  async function captureRejection(p: Promise<unknown>): Promise<unknown> {
    try {
      await p;
    } catch (err) {
      return err;
    }
    throw new Error('expected the promise to reject, but it resolved');
  }

  it('happy path: derives the org from the RUN and resolves the same-org instance past the org-filter guard', async () => {
    const fx = await seedOrgWithRun('happy');
    const instanceId = await seedGenericHttpInstance(fx.orgId, 'happy');
    // Spy so we can assert the org handed to the instance lookup came from the RUN
    // (not the instance, not a hardcoded/global value). Calls through to the real impl.
    const resolveSpy = jest.spyOn(svc, 'resolveCredentialsEnvelope');
    try {
      const envelope = await svc.resolveCredentialsEnvelopeForRun(instanceId, fx.flowRunId);

      // The resolved envelope is the vault-less generic_http/NONE shape — proves the
      // whole path ran (the run lookup did NOT throw MissingOrgFilterError, i.e. the
      // `@cross-org` marker exempted it from the guard).
      expect(envelope).toEqual({ vendor: 'generic_http', authType: ConnectorAuthTypeENUM.NONE, creds: {} });

      // The core binding: the org passed to the org-scoped instance lookup is the
      // RUN's org. If the method derived the org from anywhere else this fails.
      expect(resolveSpy).toHaveBeenCalledWith(instanceId, fx.orgId);
    } finally {
      resolveSpy.mockRestore();
      await teardownInstance(instanceId);
      await teardownRun(fx);
    }
  });

  it('fail-closed: an unknown run id throws 404 and never reaches credential resolution', async () => {
    // A syntactically-valid but nonexistent run id. No org can be derived → the
    // method must fail closed BEFORE any instance/credential lookup happens.
    const resolveSpy = jest.spyOn(svc, 'resolveCredentialsEnvelope');
    const missingRunId = '00000000-0000-7000-8000-000000000000';
    const someInstanceOrg = await seedOrgWithRun('closed');
    const instanceId = await seedGenericHttpInstance(someInstanceOrg.orgId, 'closed');
    try {
      const err = await captureRejection(svc.resolveCredentialsEnvelopeForRun(instanceId, missingRunId));
      // Assert status via getStatus() rather than instanceof — HttpException identity
      // is unreliable across jest's ESM VM realms.
      expect((err as HttpException).getStatus()).toBe(404);
      // Not a fall-through: the org-anchor bootstrap 404'd, so the org-scoped
      // credential resolver was never invoked.
      expect(resolveSpy).not.toHaveBeenCalled();
    } finally {
      resolveSpy.mockRestore();
      await teardownInstance(instanceId);
      await teardownRun(someInstanceOrg);
    }
  });

  it('IDOR boundary: an instance owned by a DIFFERENT org than the run is NOT resolvable through that run (404), because the run — not the instance — anchors the tenant', async () => {
    // The run lives in org A; the target instance lives in org B. Naming org A's
    // reachable run must NOT resolve org B's credentials.
    const runOrg = await seedOrgWithRun('idor-run');
    const otherOrg = await seedOrgWithRun('idor-other');
    const crossOrgInstanceId = await seedGenericHttpInstance(otherOrg.orgId, 'idor-other');
    const resolveSpy = jest.spyOn(svc, 'resolveCredentialsEnvelope');
    try {
      const err = await captureRejection(svc.resolveCredentialsEnvelopeForRun(crossOrgInstanceId, runOrg.flowRunId));

      // 404 — the instance lookup is org-scoped to the RUN's org (runOrg), so the
      // org-B instance misses the predicate and is reported as not-found.
      expect((err as HttpException).getStatus()).toBe(404);
      expect((err as Error).message).toMatch(/ConnectorInstance .* not found/);

      // The org anchor is the run's org, and it is what got handed to the
      // (org-scoped) instance resolver — the instance's own org (otherOrg) is never
      // consulted. This is the assertion a broken binding (derive-org-from-instance,
      // or drop the org predicate on the instance lookup) fails.
      expect(resolveSpy).toHaveBeenCalledWith(crossOrgInstanceId, runOrg.orgId);
      expect(resolveSpy).not.toHaveBeenCalledWith(crossOrgInstanceId, otherOrg.orgId);

      // Cross-check the seed really was cross-org AND is resolvable when anchored to
      // ITS OWN run — proves the 404 above is the org boundary doing its job, not a
      // malformed/never-resolvable instance giving a vacuous pass.
      const otherRunEnvelope = await svc.resolveCredentialsEnvelopeForRun(crossOrgInstanceId, otherOrg.flowRunId);
      expect(otherRunEnvelope).toEqual({ vendor: 'generic_http', authType: ConnectorAuthTypeENUM.NONE, creds: {} });
    } finally {
      resolveSpy.mockRestore();
      await teardownInstance(crossOrgInstanceId);
      await teardownRun(otherOrg);
      await teardownRun(runOrg);
    }
  });

  it('guard-contract pin: the run lookup shape WITHOUT the @cross-org marker throws MissingOrgFilterError (the marker is load-bearing)', async () => {
    // Pins the exact reason the @cross-org marker is required on the bootstrap
    // lookup: the org-anchor query cannot carry an organizationId predicate (it is
    // deriving the org), so under the dev guard it MUST rely on the marker. This is
    // the RED half of the marker's contract, proven directly against the real
    // guard-installed 'read' repository (mirrors the twin adpProxy int-spec).
    const fx = await seedOrgWithRun('marker');
    try {
      await expect(flowRunRepo.findOne({ where: { flowRunId: fx.flowRunId }, select: { flowRunId: true, organizationId: true } })).rejects.toThrow(MissingOrgFilterError);

      // GREEN half: the exact shape resolveCredentialsEnvelopeForRun uses resolves.
      const run = await flowRunRepo.findOne({
        where: { flowRunId: fx.flowRunId },
        select: { flowRunId: true, organizationId: true },
        comment: '@cross-org: bootstrap lookup of org from runId (resolveCredentialsEnvelopeForRun)',
      });
      expect(run?.organizationId).toBe(fx.orgId);
    } finally {
      await teardownRun(fx);
    }
  });
});
