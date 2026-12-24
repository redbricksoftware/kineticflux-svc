import { BadRequestException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { isDeepStrictEqual } from 'node:util';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ConnectorAuthTypeENUM, ConnectorInstance, FlowRun, RunStatusENUM, SecretRef } from '@kineticflux/shared-dto';
import { VaultClient } from '../../secretRefs/services/vault.client.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { ConnectorRegistryService } from '../services/connectorRegistry.service.js';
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
import { SUPPORTED_AUTH_TYPES, type ResolvedConnectorCredentialsEnvelope } from './credentials/envelope.js';
import { parseEpochMs, readMetadataString, ReconnectException, TOKEN_EXPIRY_SAFETY_MS, withTextForUser } from './credentials/helpers.js';
import { materialiseOllama } from './credentials/vendors/ollama.credentials.js';
import { materialiseGenericHttpApiKey, materialiseGenericHttpBasic, materialiseGenericHttpBearer, materialiseGenericHttpOAuth2 } from './credentials/vendors/generic-http.credentials.js';
import type { ResolvedMcpBearerCredentials, ResolvedMcpNoneCredentials } from './credentials/vendors/mcp.credentials.js';
import { resolveMaterialiser } from './credentials/registry.js';
import { readingForRun } from '../../orgVault/vaultRunContext.js';
import { findWithReplicaFallback } from '../../shared/db/findWithReplicaFallback.js';
import { CredentialSsrfGuardService } from '../services/credentialSsrfGuard.service.js';
import { RotatedSecretStore } from './credentials/rotatedSecret.store.js';
import { ConnectorRefreshLeaseService } from './credentials/refreshLease.service.js';
import type { MaterialiserDeps, MaterialiserEntry, RenewingMaterialiseContext } from './credentials/context.js';
import { SIGN_IN_REFUSED_AT, unmarkSignInRefused } from './credentials/signInRefusal.js';

/** generic_http and mcp have their own dispatch in `materialiseSecret` and store nothing. */
const materialiserOf = (authType: ConnectorAuthTypeENUM, vendor: string | undefined): MaterialiserEntry | undefined => (vendor === 'generic_http' || vendor === 'mcp' ? undefined : resolveMaterialiser(authType, vendor));

/**
 * Internal service used exclusively by the runner-facing endpoint
 * `GET /internal/connector-instances/:id/resolved-credentials`.
 *
 * Resolves connector credentials for a given `connectorInstanceId`, scoped to
 * the caller's `organizationId` (G2 IDOR fix). The org is the RUN's org — the
 * runner endpoint derives it from the `X-KF-Run-Id` header (run → org via the
 * read replica); svc-internal callers (trigger poll, loadOptions) pass their
 * own org. It is NEVER taken from the instance itself, so a cross-org instance
 * id 404s instead of leaking another tenant's Vault-backed credentials. Access
 * is additionally guarded at the transport level by `InternalRunnerGuard`
 * (SVC_INTERNAL_TOKEN bearer + HMAC).
 *
 * Serves the auth-types enumerated in `SUPPORTED_AUTH_TYPES`
 * (credentials/envelope.ts — the source of truth; do NOT re-enumerate it here).
 * That set has grown to cover roughly the whole connector catalog (~70 auth
 * types: S3_ACCESS_KEY, SFTP, the generic_http NONE/BEARER/BASIC/API_KEY/OAUTH2
 * modes, OLLAMA_CONNECTION, and the per-vendor OAuth2 / API-key / database /
 * messaging types). Any auth-type NOT in that set results in a 400 so we never
 * inadvertently expose credentials whose shape the runner-side dispatcher cannot
 * parse.
 *
 * See: meta/docs/superpowers/specs/2026-05-08-artifact-storage-design.md §6.3
 * See: meta/docs/superpowers/specs/2026-05-11-sftp-connector-design.md §3.7
 *
 * MAINTENANCE NOTE (svc-qual-003): the ~70 per-authType materialisers that once
 * lived inline in this file have been extracted into a credential materialiser
 * registry under `src/connectors/internal/credentials/` — one small module per
 * vendor (`credentials/vendors/*.credentials.ts`), each exporting a
 * `MaterialiserEntry` keyed by (authType[, vendor]) and aggregated in
 * `credentials/vendors/index.ts`. `resolveCredentialsEnvelope` now dispatches
 * through `resolveMaterialiser` instead of a ~70-arm switch; the envelope union +
 * `SUPPORTED_AUTH_TYPES` moved to `credentials/envelope.ts`. The highest-value
 * safety net — "every SUPPORTED_AUTH_TYPES member reaches a real dispatch arm,
 * never the default throw" — is preserved by the `resolve switch exhaustiveness
 * over SUPPORTED_AUTH_TYPES` test in connectorInstanceInternal.service.spec.ts plus
 * the registry↔SUPPORTED_AUTH_TYPES parity test in credentials/registry.spec.ts.
 */
@Injectable()
export class ConnectorInstanceInternalService {
  private readonly logger = new Logger(ConnectorInstanceInternalService.name);
  private readonly materialiserDeps: MaterialiserDeps;

  constructor(
    @InjectRepository(ConnectorInstance, 'read')
    private readonly instanceRead: Repository<ConnectorInstance>,
    @InjectRepository(SecretRef, 'read')
    private readonly secretRefRead: Repository<SecretRef>,
    private readonly vault: VaultClient,
    private readonly secretRefService: SecretRefService,
    private readonly connectorRegistry: ConnectorRegistryService,
    private readonly marketoToken: MarketoTokenService,
    private readonly paypalToken: PaypalTokenService,
    private readonly sfmcToken: SfmcTokenService,
    private readonly salesforceToken: SalesforceTokenService,
    private readonly paylocityToken: PaylocityTokenService,
    private readonly cventToken: CventTokenService,
    private readonly coupaToken: CoupaTokenService,
    private readonly domoToken: DomoTokenService,
    private readonly sugarcrmToken: SugarcrmTokenService,
    private readonly zoominfoToken: ZoominfoTokenService,
    private readonly anaplanToken: AnaplanTokenService,
    private readonly oneloginToken: OneloginTokenService,
    private readonly microsoftToken: MicrosoftTokenService,
    private readonly genericHttpToken: GenericHttpTokenService,
    private readonly googleToken: GoogleTokenService,
    private readonly jiraToken: JiraTokenService,
    private readonly quickbooksToken: QuickbooksTokenService,
    private readonly zoomToken: ZoomTokenService,
    private readonly xeroToken: XeroTokenService,
    private readonly zohoToken: ZohoTokenService,
    private readonly yotpoToken: YotpoTokenService,
    private readonly shopwareToken: ShopwareTokenService,
    private readonly clientCredentialsToken: ClientCredentialsTokenService,
    private readonly gustoToken: GustoTokenService,
    private readonly squareToken: SquareTokenService,
    private readonly oauthRefreshToken: OauthRefreshTokenService,
    @InjectRepository(FlowRun, 'read')
    private readonly flowRunRead: Repository<FlowRun>,
    // RES-SVC-12r: primary fallback for a replica miss on the bootstrap lookup.
    @InjectRepository(FlowRun)
    private readonly flowRunPrimary: Repository<FlowRun>,
    private readonly ssrfGuard: CredentialSsrfGuardService,
    private readonly rotatedSecrets: RotatedSecretStore,
    // Single-flight lease over credential materialisation. Deliberately LAST so
    // adding a vendor token service above it stays a one-line change.
    private readonly refreshLease: ConnectorRefreshLeaseService,
    // What a person has just saved may not have reached the replica yet.
    @InjectRepository(ConnectorInstance)
    private readonly instancePrimary: Repository<ConnectorInstance>,
    @InjectRepository(SecretRef)
    private readonly secretRefPrimary: Repository<SecretRef>,
  ) {
    this.materialiserDeps = {
      logger: this.logger,
      connectorRegistry,
      marketoToken,
      paypalToken,
      sfmcToken,
      salesforceToken,
      paylocityToken,
      cventToken,
      coupaToken,
      domoToken,
      sugarcrmToken,
      zoominfoToken,
      anaplanToken,
      oneloginToken,
      microsoftToken,
      genericHttpToken,
      googleToken,
      jiraToken,
      quickbooksToken,
      zoomToken,
      xeroToken,
      zohoToken,
      yotpoToken,
      shopwareToken,
      clientCredentialsToken,
      gustoToken,
      squareToken,
      oauthRefreshToken,
    };
  }

  /**
   * CONNSAVE-SSRF: resolution-time SSRF gate. Save persists any shape-valid config;
   * THIS is where host publicness is enforced — one dispatch per resolution arm,
   * covering all resolution callers (runner endpoint, agent runtime, trigger
   * poll/stream, loadOptions). Guard self-gates on isDeployedEnv() (D3 dev
   * carve-out) and throws 400 CONNECTOR_HOST_NOT_ALLOWED (D4, non-retryable).
   *
   * NOT egress-time, despite what this comment used to say (SVC-SEC-136). svc
   * resolves and checks, then hands the runner a HOSTNAME; the runner resolves
   * again and opens the socket. The check therefore happens strictly BEFORE
   * egress, in a different process, and cannot close DNS rebinding on its own —
   * that is the runner's dial-time pinning's job, which covers every transport
   * except SFTP's data path and the mongodb credential probe. Full assessment and
   * the recommended runner-local follow-up: the ACCEPTED RISK note at the top of
   * credentialSsrfGuard.service.ts.
   * Signature takes the raw vendor so a future on-prem-agent carve-out can add
   * run-context here without touching call sites.
   *
   * `parsed` (the Vault payload) is supplied only by the E4 vault-backed dispatch;
   * the vault-less arms (E1/E2/E3) pass metadata alone and take the single-guard
   * path. When BOTH views exist they are guarded under BOTH merge orderings,
   * because the materialisers downstream DISAGREE on which view they read: most
   * consume the merged object, but the mcp/BEARER arm here plus the generic-http
   * (`tokenUrl`), salesforce (`myDomainUrl`), azure (`accountName`) and
   * woocommerce (`storeUrl`) materialisers read `instance.metadata[field]`
   * directly. Guarding one ordering would validate a host the runner never dials
   * while the host it DOES dial goes unchecked. The second dispatch is skipped
   * when the two orderings are identical — i.e. no key collides with a differing
   * value — so the universal disjoint-keys case costs no extra DNS resolution.
   *
   * This completeness argument holds only because every case in
   * `credentialSsrfGuard.service.ts`'s `enforceSchemaRegisteredUrlSsrfGuard`
   * switch reads exactly one credsJson key — see the invariant comment there.
   */
  private async guardEgress(vendor: string | undefined, metadata: Record<string, unknown>, parsed?: Record<string, unknown>): Promise<void> {
    const vendorKey = vendor ?? '';
    if (!parsed) {
      await this.ssrfGuard.enforceSchemaRegisteredUrlSsrfGuard(vendorKey, metadata);
      return;
    }
    await this.ssrfGuard.enforceSchemaRegisteredUrlSsrfGuard(vendorKey, { ...metadata, ...parsed });
    // Shallow own-key comparison only — a deep compare of unrelated credential
    // values would be pointless work, and identity-inequality on a nested object
    // merely costs one extra (fail-safe) guard pass.
    const orderingsDiffer = Object.keys(metadata).some((key) => Object.hasOwn(parsed, key) && !Object.is(metadata[key], parsed[key]));
    if (!orderingsDiffer) return;
    await this.ssrfGuard.enforceSchemaRegisteredUrlSsrfGuard(vendorKey, { ...parsed, ...metadata });
  }

  /**
   * Resolve credentials for the runner, binding the lookup to the organization
   * that owns the CURRENTLY-EXECUTING run (named by `flowRunId`, sourced from
   * the `X-KF-Run-Id` header). This is the run-as-anchor pattern (mirrors
   * orgVault.resolveSecretsForRun): the runner's flow graph already tells it
   * which connector instances belong to its run, and binding to the run's org
   * means a compromised runner (or a leaked SVC_INTERNAL_TOKEN) can no longer
   * resolve a DIFFERENT org's credentials by passing an arbitrary instance id —
   * the cross-org instance simply misses the org predicate and 404s.
   *
   * Throws 404 if the run does not exist; the org binding therefore fails
   * closed. The instance lookup is then org-scoped via resolveCredentialsEnvelope.
   */
  async resolveCredentialsEnvelopeForRun(connectorInstanceId: string, flowRunId: string): Promise<ResolvedConnectorCredentialsEnvelope> {
    const run = await findWithReplicaFallback('connector_credentials', this.flowRunRead, this.flowRunPrimary, (repo) =>
      repo.findOne({
        where: { flowRunId },
        select: { flowRunId: true, organizationId: true, status: true },
        // `@cross-org:` marker opts this legitimate org-anchor lookup out of the
        // MissingOrgFilter dev guard: we cannot scope by organizationId here because
        // this very query is deriving it from the run. Mirrors the identical
        // bootstrap in orgVault.resolveSecretsForRun. Without it, the guard throws in
        // dev/staging and every connector-using flow run 500s at credential resolution.
        comment: '@cross-org: bootstrap lookup of org from runId (resolveCredentialsEnvelopeForRun)',
      }),
    );
    if (!run) {
      // Distinguishable not-found messages are intentional here. This service's
      // three miss paths (run / ConnectorInstance / SecretRef) throw entity-tagged
      // messages; in prod the GlobalExceptionFilter redacts the embedded UUID to
      // `[id]` but leaves the entity-type prefix, so the body still names WHICH
      // entity missed. That is an accepted, useful internal-debugging aid — NOT an
      // enumeration oracle: this endpoint is reachable only by an authenticated
      // internal caller (InternalRunnerGuard: SVC_INTERNAL_TOKEN + HMAC) and the
      // lookup is already org-scoped (G2 IDOR fix). The uniform-401/404
      // anti-enumeration property this codebase enforces is for the EXTERNAL,
      // unauthenticated webhook-ingress paths, not this internal one.
      throw new NotFoundException(`Run ${flowRunId} not found`);
    }
    if (run.status !== RunStatusENUM.RUNNING) {
      throw new ServiceUnavailableException(`Run ${flowRunId} is not running`);
    }
    return readingForRun(flowRunId, () => this.resolveCredentialsEnvelope(connectorInstanceId, run.organizationId));
  }

  /**
   * Resolve credentials and return them in a tagged `{ authType, creds }`
   * envelope. The runner-side dispatcher branches on `authType` to pick
   * the right parser. New auth-types extend `SUPPORTED_AUTH_TYPES` and add a
   * materialiser to the credential registry (`credentials/vendors/`).
   *
   * To resolve can refresh a token at the vendor and store it. A caller that can use one
   * kind only names it in `onlyAuthType`: another kind is refused before that (svc-979-01).
   */
  async resolveCredentialsEnvelope(connectorInstanceId: string, organizationId: string, onlyAuthType?: ConnectorAuthTypeENUM): Promise<ResolvedConnectorCredentialsEnvelope> {
    // G2 IDOR fix: scope the lookup by organizationId. Previously this resolved
    // by connectorInstanceId alone, so a caller (a compromised runner, or anyone
    // holding a leaked SVC_INTERNAL_TOKEN) could resolve ANY org's Vault-backed
    // credentials by id. The org is supplied by the caller's RUN context (the
    // runner endpoint derives it from X-KF-Run-Id; the trigger-poll + loadOptions
    // callers pass their own org) — never from the instance itself. A
    // cross-org id now misses the predicate and 404s instead of leaking creds.
    // (Also closes the find-by-PK-on-a-tenant-table anti-pattern that trips
    // MissingOrgFilterError in dev.)
    const found = await this.instanceRead.findOne({
      where: { connectorInstanceId, organizationId },
      relations: {
        connector: true,
      },
    });

    if (!found) {
      throw new NotFoundException(`ConnectorInstance ${connectorInstanceId} not found`);
    }

    let instance: ConnectorInstance = found;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.resolveInstance(instance, onlyAuthType);
      } catch (err) {
        const changed: ConnectorInstance | undefined = attempt < MAX_ATTEMPTS ? await this.changedSince(instance, err) : undefined;
        if (!changed) throw withTextForUser(err, instance.connector?.displayName ?? instance.connector?.vendor ?? 'saved', instance.name);
        instance = changed;
      }
    }
  }

  /** The connection as it is now, if a person has saved it since it was read: then what failed was about the old one (svc-1009-02). */
  private async changedSince(instance: ConnectorInstance, err: unknown): Promise<ConnectorInstance | undefined> {
    if (err instanceof ServiceUnavailableException && !(err instanceof ConnectionChangedException)) return undefined;
    const now = await this.currentInstance(instance);
    return now && !isSameConnection(now, instance) ? now : undefined;
  }

  private currentInstance({ connectorInstanceId, organizationId }: ConnectorInstance): Promise<ConnectorInstance | null> {
    return this.instancePrimary.findOne({ where: { connectorInstanceId, organizationId }, relations: { connector: true } });
  }

  private async assertUnchanged(instance: ConnectorInstance): Promise<void> {
    const now = await this.currentInstance(instance);
    if (!now) throw new NotFoundException(`ConnectorInstance ${instance.connectorInstanceId} not found`);
    if (!isSameConnection(now, instance)) throw new ConnectionChangedException();
  }

  /** All of {@link resolveCredentialsEnvelope} that can refuse a connection, so that each refusal gets its text there (runner-238-01). */
  private async resolveInstance(instance: ConnectorInstance, onlyAuthType: ConnectorAuthTypeENUM | undefined): Promise<ResolvedConnectorCredentialsEnvelope> {
    const { connectorInstanceId } = instance;
    if (!instance.enabled) {
      throw new ReconnectException(`ConnectorInstance ${connectorInstanceId} is disabled`, 'It is turned off. Turn it on again, or choose another connection.');
    }

    // Phase 4: read instance.authType first (multi-auth path), fall back to
    // connector.authType (single-auth back-compat). Both single-auth instances
    // ship with instance.authType === null so behavior is unchanged.
    const authType: ConnectorAuthTypeENUM | undefined = instance.authType ?? instance.connector?.authType;
    const vendor = instance.connector?.vendor;

    if (onlyAuthType !== undefined && authType !== onlyAuthType) {
      throw new ReconnectException(`ConnectorInstance ${connectorInstanceId} has authType='${authType}', not '${onlyAuthType}'`, 'It is of another kind than is needed here. Choose another connection.');
    }

    if (!authType || !SUPPORTED_AUTH_TYPES.has(authType)) {
      this.logger.warn(`ConnectorInstanceInternalService: refused credential resolution for unsupported authType='${authType}' connectorInstanceId=${connectorInstanceId}`);
      throw new ReconnectException(`Credential resolution is not supported for connector authType='${authType}'`, 'Connections of this kind do not work here. Choose another connection.');
    }

    // Phase 4 fast-path: generic_http with authType=NONE is a vault-less
    // configuration (instance has secretRefId=null by construction). Return
    // an empty creds envelope without round-tripping Vault. This is one of THREE
    // vault-less arms permitted to have a null secretRefId — all short-circuit
    // BEFORE the `if (!instance.secretRefId)` guard below: generic_http/NONE
    // (here), OLLAMA_CONNECTION, and mcp/NONE. Every other arm requires a SecretRef.
    if (vendor === 'generic_http' && authType === ConnectorAuthTypeENUM.NONE) {
      await this.guardEgress(vendor, instance.metadata ?? {});
      return { vendor: 'generic_http', authType: ConnectorAuthTypeENUM.NONE, creds: {} };
    }

    // Phase 1 (standalone-component credential migration): OLLAMA_CONNECTION's
    // envelope has no Vault payload — baseUrl lives entirely on instance.metadata
    // (mcp/NONE below is the other non-generic_http vault-less arm). Short-circuit
    // before the SecretRef lookup just like the generic_http NONE arm above.
    if (authType === ConnectorAuthTypeENUM.OLLAMA_CONNECTION) {
      await this.guardEgress(vendor, instance.metadata ?? {});
      const creds = materialiseOllama(connectorInstanceId, instance);
      return { authType: ConnectorAuthTypeENUM.OLLAMA_CONNECTION, creds };
    }

    // MCP server NONE: serverUrl lives on metadata, no Vault needed.
    if (vendor === 'mcp' && authType === ConnectorAuthTypeENUM.NONE) {
      const serverUrl = readMetadataString(instance.metadata, 'serverUrl');
      if (!serverUrl) {
        throw new BadRequestException(`MCP ConnectorInstance ${connectorInstanceId} missing serverUrl in metadata`);
      }
      await this.guardEgress(vendor, instance.metadata ?? {});
      const creds: ResolvedMcpNoneCredentials = { serverUrl };
      return { vendor: 'mcp', authType: ConnectorAuthTypeENUM.NONE, creds };
    }

    if (!instance.secretRefId) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} has no associated SecretRef — cannot resolve credentials`);
    }
    return this.materialiseRenewed(instance, instance.secretRefId, authType, vendor);
  }

  /**
   * Renew the token of a sign-in if it ends soon, as a run does before it uses the connection, and store
   * the new one. Nothing else is done or checked, so a connection that is switched off has its token renewed too.
   */
  async renewStoredToken(instance: ConnectorInstance): Promise<void> {
    const authType = instance.authType ?? instance.connector?.authType;
    const vendor = instance.connector?.vendor;
    if (!instance.secretRefId || !authType || !materialiserOf(authType, vendor)?.renewsStoredToken) return;
    try {
      await this.materialiseRenewed(instance, instance.secretRefId, authType, vendor);
    } catch (err) {
      const changed = await this.changedSince(instance, err);
      if (!changed) throw err;
      await this.renewStoredToken(changed);
    }
  }

  /** `renewStoredToken`, and for a sign-in whose access token is not stored, use it once: a vendor ends one that nothing uses (D125). */
  async keepSignIn(instance: ConnectorInstance): Promise<void> {
    const { connectorInstanceId, organizationId, secretRefId } = instance;
    const authType = instance.authType ?? instance.connector?.authType;
    const entry = authType && materialiserOf(authType, instance.connector?.vendor);
    if (secretRefId && entry?.renewsStoredToken && entry.useSignIn) {
      const { value } = await this.readSecret(connectorInstanceId, instance, secretRefId);
      if (await entry.useSignIn(parseSecret(connectorInstanceId, value), this.materialiserDeps)) {
        await this.secretRefService.restartAge(organizationId, secretRefId);
        return this.unmarkRefused(instance);
      }
    }
    return this.renewStoredToken(instance);
  }

  /** The sign-in works: it no longer shows as failed in the list, if that was because of an earlier renewal. */
  private async unmarkRefused(instance: ConnectorInstance): Promise<void> {
    await unmarkSignInRefused(this.instancePrimary, instance).catch((err: unknown) => {
      this.logger.warn('A connection whose sign-in works may still show as failed', { connectorInstanceId: instance.connectorInstanceId, error: err instanceof Error ? err.name : 'unknown' });
    });
  }

  private async materialiseRenewed(instance: ConnectorInstance, secretRefId: string, authType: ConnectorAuthTypeENUM, vendor: string | undefined): Promise<ResolvedConnectorCredentialsEnvelope> {
    const { connectorInstanceId } = instance;
    const entry = materialiserOf(authType, vendor);
    const materialise = (secret: ReadSecret, secretRefService: RenewingMaterialiseContext['deps']['secretRefService']) => this.materialiseSecret(connectorInstanceId, instance, authType, vendor, entry, secret, secretRefService);

    const secret = await this.readSecret(connectorInstanceId, instance, secretRefId);
    if (!this.isAboutToRenew(entry, instance, secret) && (!entry?.renewsStoredToken || (await this.rotatedSecrets.newest(secretRefId, secret.value)) === secret.value)) {
      return materialise(secret, NOTHING_TO_STORE);
    }

    // ── Single-flight lease over the renewal of a stored token ───────────────
    // Read `{accessToken, refreshToken}`, redeem the refresh token, write the new pair
    // back: two runs that do it at once redeem the same refresh token, which STRANDS the
    // connection for a vendor whose refresh token can be used once.
    //
    // The lease wraps the read too: the one that waited reads what the winner has
    // written, and finds a token that needs no renewal.
    //
    // Fail-open on Redis unavailability, argued on ConnectorRefreshLeaseService:
    // this sits on the run critical path, and failing closed would trade a rare
    // token race for every connector-using run failing during a Redis blip.
    const whileWaiting = async () => {
      await this.assertUnchanged(instance);
      const current = await this.readSecret(connectorInstanceId, instance, secretRefId);
      const newest = { ...current, value: await this.rotatedSecrets.newest(secretRefId, current.value) };
      return this.isAboutToRenew(entry, instance, newest, 5_000) ? undefined : materialise(newest, NOTHING_TO_STORE);
    };
    return this.refreshLease.runExclusive(
      secretRefId,
      async (stillLeased, isAlone) => {
        // Whoever has waited may hold a connection that was changed meanwhile.
        await this.assertUnchanged(instance);
        const renewal = { superseded: false };
        let inVault = '';
        const renew = async () => {
          const current = await this.readSecret(connectorInstanceId, instance, secretRefId);
          // A token renewed earlier may not have reached the vault.
          const { value, stored } = await this.rotatedSecrets.latest(instance.organizationId, secretRefId, current.value, stillLeased);
          inVault = current.value;
          return materialise(
            { ...current, value },
            {
              update: async (organizationId, refId, { value: renewed }, actor) => {
                renewal.superseded = (await this.rotatedSecrets.save(organizationId, refId, stored, renewed, actor, stillLeased)) !== renewed;
                await this.unmarkRefused(instance);
              },
            },
          );
        };
        const envelope = await renew().catch(async (err: unknown) => {
          // The vendor may refuse a refresh token because another server has just used it (svc-1009-04).
          if (!(err instanceof BadRequestException) || !(await this.isReplaced(instance, secretRefId, inVault, isAlone))) throw err;
          return renew();
        });
        // This server was so slow that the lease ran out and another one has renewed
        // the token since: the one in this envelope may be dead (svc-919-02).
        return renewal.superseded ? renew() : envelope;
      },
      whileWaiting,
    );
  }

  /** Whether the secret has another value now. Without the lease the other server may still be about to store it. */
  private async isReplaced(instance: ConnectorInstance, secretRefId: string, before: string, isAlone: boolean): Promise<boolean> {
    for (const delay of isAlone ? [0] : [0, ...REPLACED_WITHIN_MS]) {
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      const { value } = await this.readSecret(instance.connectorInstanceId, instance, secretRefId);
      if (value !== before) return true;
    }
    return false;
  }

  /** Whether to materialise this secret will redeem its refresh token. The margin has a minute more than the materialisers have, so that none decides otherwise a moment later. Those who wait add only seconds, or all would wait for each other in that minute. */
  private isAboutToRenew(entry: MaterialiserEntry | undefined, instance: ConnectorInstance, { value }: ReadSecret, earlierMs = 60_000): boolean {
    if (!entry?.renewsStoredToken || entry.hasApp?.() === false) return false;
    const { connectorInstanceId } = instance;
    const parsed = parseSecret(connectorInstanceId, value);
    if (typeof entry.renewsStoredToken === 'function' && !entry.renewsStoredToken(parsed)) return false;
    if (entry.storedTokenFits?.({ connectorInstanceId, instance, parsed }) === false) return true;
    const expiresAt = parseEpochMs(parsed.accessTokenExpiresAt);
    return !parsed.accessToken || expiresAt === undefined || Date.now() >= expiresAt - (entry.renewalMarginMs ?? TOKEN_EXPIRY_SAFETY_MS) - earlierMs;
  }

  /** The SecretRef of the instance and what the vault has for it. */
  private async readSecret(connectorInstanceId: string, instance: ConnectorInstance, secretRefId: string): Promise<ReadSecret> {
    // Resolve the SecretRef. Include organizationId in the predicate even
    // though secretRefId is a PK — the dev MissingOrgFilterError guard requires
    // every tenant-scoped query to scope by orgId (defense-in-depth so a stale
    // / cross-org id can never leak a secret).
    // Filter `isActive: true` so a soft-deleted / rotated-out SecretRef can
    // never be decrypted for a run (H3). This matches SecretRefService.resolve()
    // semantics — an inactive ref is treated as not-found.
    const secretRef = await findWithReplicaFallback('connector_secret_ref', this.secretRefRead, this.secretRefPrimary, (repo) =>
      repo.findOne({
        where: { secretRefId, organizationId: instance.organizationId, isActive: true },
      }),
    );
    if (!secretRef) {
      throw new NotFoundException(`SecretRef ${secretRefId} for ConnectorInstance ${connectorInstanceId} not found`);
    }

    // Decrypt from Vault — Phase-aware: routes through SecretRefService.resolve()
    // which handles both Phase 1 (plaintext KV read) and Phase 2 (Transit-wrapped
    // DEK + AES-GCM). Calling vault.read() directly would return ciphertext for
    // Phase-2 orgs, causing JSON.parse to throw "is not valid JSON" (XC-secrets-F1).
    let resolved: string;
    try {
      resolved = await this.secretRefService.resolve(instance.organizationId, secretRefId, 'runner-credential-resolver');
    } catch (err) {
      // Log a category string + error class/status (never err.message — the Vault
      // client may embed a response body or token in its message string and
      // KFLogger key-redaction does NOT scrub message text; XC-secrets-F5).
      const errClass = err instanceof Error ? err.constructor.name : 'UnknownError';
      this.logger.error('Failed to read Vault secret for ConnectorInstance', { connectorInstanceId, errClass });
      throw err;
    }

    return { secretRef, value: resolved };
  }

  /** Parse, SSRF-guard, and dispatch to the materialiser. */
  private async materialiseSecret(
    connectorInstanceId: string,
    instance: ConnectorInstance,
    authType: ConnectorAuthTypeENUM,
    vendor: string | undefined,
    entry: MaterialiserEntry | undefined,
    { secretRef, value }: ReadSecret,
    secretRefService: RenewingMaterialiseContext['deps']['secretRefService'],
  ): Promise<ResolvedConnectorCredentialsEnvelope> {
    const deps = { ...this.materialiserDeps, secretRefService };
    // Vault JSON (common — each auth-type does its own shape check below)
    const parsed = parseSecret(connectorInstanceId, value);

    // E4: the single dispatch covering every vault-backed arm below (generic_http
    // modes, mcp BEARER, and the whole materialiser registry). A vendor's
    // host/URL field can sit on EITHER side of the schema-driven secret split, so
    // the guard is handed both views and merges them itself (see guardEgress —
    // it guards both orderings when they disagree).
    await this.guardEgress(vendor, instance.metadata ?? {}, parsed);

    // Phase 4: generic_http dispatch BEFORE the registry dispatch below.
    // Each mode has its own materialiser; the envelope arm tags with
    // vendor='generic_http' so the runner branch is unambiguous.
    if (vendor === 'generic_http') {
      switch (authType) {
        case ConnectorAuthTypeENUM.BEARER:
          return {
            vendor: 'generic_http',
            authType: ConnectorAuthTypeENUM.BEARER,
            creds: materialiseGenericHttpBearer(connectorInstanceId, parsed),
          };
        case ConnectorAuthTypeENUM.BASIC:
          return {
            vendor: 'generic_http',
            authType: ConnectorAuthTypeENUM.BASIC,
            creds: materialiseGenericHttpBasic(connectorInstanceId, parsed),
          };
        case ConnectorAuthTypeENUM.API_KEY:
          return {
            vendor: 'generic_http',
            authType: ConnectorAuthTypeENUM.API_KEY,
            creds: materialiseGenericHttpApiKey(connectorInstanceId, instance, parsed),
          };
        case ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS:
          return {
            vendor: 'generic_http',
            authType: ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS,
            ...(await materialiseGenericHttpOAuth2(connectorInstanceId, instance, parsed, deps)),
          };
        default:
          throw new BadRequestException(`generic_http does not support authType='${authType}'`);
      }
    }

    if (vendor === 'mcp') {
      const serverUrl = readMetadataString(instance.metadata, 'serverUrl');
      if (!serverUrl) {
        throw new BadRequestException(`MCP ConnectorInstance ${connectorInstanceId} missing serverUrl in metadata`);
      }
      if (authType === ConnectorAuthTypeENUM.BEARER) {
        // Use typeof narrowing (not `as string`) — consistent with every other
        // materialiser in this file; avoids forwarding a non-string truthy value
        // (e.g. a JSON number) into the MCP envelope (svc-12-F5).
        const token = parsed.token;
        if (typeof token !== 'string' || !token) {
          throw new BadRequestException(`MCP ConnectorInstance ${connectorInstanceId}: Vault secret missing 'token' field`);
        }
        const creds: ResolvedMcpBearerCredentials = { serverUrl, token };
        return { vendor: 'mcp', authType: ConnectorAuthTypeENUM.BEARER, creds };
      }
      throw new BadRequestException(`MCP connector does not support authType='${authType}'`);
    }

    // Legacy per-authType dispatch now lives in the credential materialiser
    // registry (src/connectors/internal/credentials/): one small module per
    // vendor, each exporting a MaterialiserEntry keyed by (authType[, vendor]) and
    // aggregated in credentials/vendors/index.ts. resolveMaterialiser resolves the
    // vendor-specific entry first, then falls back to the generic authType entry.
    if (!entry) {
      // Unreachable in practice: SUPPORTED_AUTH_TYPES gate above keeps us in a
      // handled case. A newly-added-but-unwired authType lands here instead of
      // silently leaking — same error as the old unreachable tail.
      throw new BadRequestException(`Credential resolution is not supported for connector authType='${authType}'`);
    }
    return entry.materialise({
      connectorInstanceId,
      organizationId: instance.organizationId,
      instance,
      parsed,
      secretRef,
      vendor,
      authType,
      deps,
    });
  }
}

/** How often a connection that people keep saving is read again. */
const MAX_ATTEMPTS = 3;
/** The pauses in which another server gets its new token into the vault. */
const REPLACED_WITHIN_MS = [250, 500, 1_000];

/** Somebody has saved the connection while this run waited for its token. */
class ConnectionChangedException extends ServiceUnavailableException {
  constructor() {
    super({ code: 'CREDENTIALS_BEING_RENEWED', message: 'This connection was changed just now. Try again in a moment.', retryAfterSeconds: 5 });
  }
}

const isSameConnection = (a: ConnectorInstance, b: ConnectorInstance): boolean => a.secretRefId === b.secretRefId && a.authType === b.authType && a.enabled === b.enabled && isDeepStrictEqual(ofThePerson(a.metadata), ofThePerson(b.metadata));

/** Without the mark of a renewal, which can come and go while a run uses the connection. */
function ofThePerson(metadata: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const rest = { ...metadata };
  delete rest[SIGN_IN_REFUSED_AT];
  return rest;
}

interface ReadSecret {
  readonly secretRef: SecretRef;
  readonly value: string;
}

/** For a materialiser that is not expected to store anything: what it stores without the lease could replace a newer token. */
const NOTHING_TO_STORE = {
  update: () => Promise.reject(new Error('a token was renewed without the lease for it')),
};

function parseSecret(connectorInstanceId: string, value: string): Record<string, unknown> {
  try {
    return JSON.parse(value) as Record<string, unknown>;
  } catch {
    throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is not valid JSON`);
  }
}
