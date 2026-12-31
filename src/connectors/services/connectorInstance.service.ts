import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { fetchNoRedirect } from '../../shared/network/fetchNoRedirect.js';
import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, InternalServerErrorException, Logger, NotFoundException, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import {
  Connector,
  ConnectorEnvironmentENUM,
  ConnectorInstance,
  CredentialTestStatusENUM,
  ConnectorInstanceUsage,
  ConnectorAuthTypeENUM,
  ConnectorInstanceUsageDTO,
  ConnectorInstanceUsageFlowDTO,
  CreateConnectorInstanceDTO,
  CredentialTestResponseDTO,
  discriminatorFieldKeys,
  PreviewConnectorTestDTO,
  PreviewConnectorTestResultDTO,
  UpdateConnectorInstanceDTO,
} from '@kineticflux/shared-dto';
import { HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { DataSource, EntityManager, In, Not, QueryFailedError, Repository } from 'typeorm';
import { SignInAgainRefusedException } from './signInAgainRefused.exception.js';
import { ConnectorStatusENUM, SecretMadeForENUM, SecretRef } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { StringUtil } from '../../utils/string.util.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { INSTANCE_SECRET_REF_PREFIX, VALUE_SET_BY_PERSON, isForAnyUse } from '../../secretRefs/secretRefNames.js';
import { VAULT_UNAVAILABLE_RETRY_AFTER_SECONDS, VaultUnavailableException, isVaultValueMissing } from '../../secretRefs/services/vault.client.js';
import { ConnectorRegistryService } from './connectorRegistry.service.js';
import { CredentialSsrfGuardService } from './credentialSsrfGuard.service.js';
import { CredentialValidationService } from './credentialValidation.service.js';
import { ConnectorInstanceInternalService } from '../internal/connectorInstanceInternal.service.js';
import { withSavedAdpRegion } from '../internal/adpRegions.js';
import { ConnectorRefreshLeaseService } from '../internal/credentials/refreshLease.service.js';
import { RotatedSecretStore } from '../internal/credentials/rotatedSecret.store.js';
import { reasonForUser } from '../internal/credentials/helpers.js';
import { SIGN_IN_ENDS_AT, SIGN_IN_REFUSED_AT } from '../internal/credentials/signInRefusal.js';
import { OAUTH_ACCOUNT_ID_KEY } from './reissueOAuthInstance.util.js';
import { validDataverseUrl } from '../utils/dataverseUrl.util.js';
import { assertZuoraUrl } from '../utils/zuoraUrl.util.js';
import { assertSecretsForNewAddress, changedAddress } from '../utils/newAddress.util.js';
import type { CredentialSchemaDTO } from '@kineticflux/shared-dto/connectors/credential-schema.dto';
import { isVaultField } from '../utils/vaultField.util.js';
import { isCredsFieldRemoval, matchesRequiredWhen, mergeCredsPatch, withoutUnchosenFields } from '../utils/credsRemoval.util.js';
import { AWS_CLIENT_BOUNDS } from '../../shared/aws/awsClientBounds.js';

/**
 * Vendors whose credential form has its own `authMode` select, mapped to the
 * authType each mode is stored under. `authMode` decides which fields are required;
 * authType selects the DTO and the runtime materialiser. A row where they differ
 * saves but cannot be used, so every write keeps them equal (see resolveAuthMode).
 */
const AUTH_TYPE_BY_AUTH_MODE: Readonly<Record<string, Readonly<Record<string, ConnectorAuthTypeENUM>>>> = {
  snowflake: { keypair: ConnectorAuthTypeENUM.SNOWFLAKE_KEYPAIR, password: ConnectorAuthTypeENUM.SNOWFLAKE_PASSWORD },
  github: { pat: ConnectorAuthTypeENUM.GITHUB_PAT, app: ConnectorAuthTypeENUM.GITHUB_APP },
};

/** How often an update begins again because somebody else changed the connection meanwhile. */
const MAX_UPDATE_ATTEMPTS = 5;

class ConnectionChangedMeanwhile extends Error {}

/** The columns that an update writes, or decides by. */
const savedByUpdate = (i: ConnectorInstance) => ({
  name: i.name,
  secretRefId: i.secretRefId ?? null,
  authType: i.authType ?? null,
  enabled: i.enabled,
  metadata: i.metadata ?? null,
  environment: i.environment,
  lastTestStatus: i.lastTestStatus ?? null,
  lastTestedAt: i.lastTestedAt ?? null,
});

/** What the person who changes a connection may do besides. */
export interface ConnectionCaller {
  /** Holds SECRET_MANAGE in the organization. */
  managesSecrets?: boolean;
}

// Wall-clock bound for the best-effort provider-side OAuth token revocation on
// instance delete. Revocation is fire-and-forget — a hung provider must NOT
// block the delete (PATTERN-ABORT). 5s is generous for a single POST/DELETE.
const OAUTH_REVOKE_TIMEOUT_MS = 5_000;

/**
 * The (vendor, authType) pairs this service knows how to revoke at the provider.
 *
 * Both halves of the key are load-bearing. `authType` alone does NOT identify a
 * provider: the seed catalog registers TWO BOT_TOKEN vendors — slack and
 * telegram — and telegram's credential schema stores its live token under the
 * same `botToken` key Slack's arm reads. Dispatching on authType alone
 * therefore POSTs a Telegram bot token to slack.com/api/auth.revoke as a Bearer
 * header: cross-vendor credential egress to an unrelated third party, while the
 * Telegram token itself is never revoked. Every arm must match the vendor that
 * owns the endpoint being called.
 */
export const REVOCATION_ARMS: ReadonlyArray<{ vendor: string; authType: ConnectorAuthTypeENUM }> = [
  { vendor: 'google', authType: ConnectorAuthTypeENUM.GOOGLE_OAUTH2 },
  { vendor: 'slack', authType: ConnectorAuthTypeENUM.BOT_TOKEN },
  { vendor: 'airtable', authType: ConnectorAuthTypeENUM.AIRTABLE_OAUTH2 },
];

/**
 * AuthTypes for which SOME vendor has a revocation arm. Used only to tell
 * "this vendor has no revocation endpoint, by design" (silent) apart from
 * "this vendor shares a revocable authType but no arm claims it" (warn) — the
 * latter is how a newly-seeded vendor announces that it needs its own arm
 * rather than silently inheriting another vendor's.
 */
const REVOCABLE_AUTH_TYPES: ReadonlySet<ConnectorAuthTypeENUM> = new Set(REVOCATION_ARMS.map((a) => a.authType));

/**
 * Reserved SecretRef name prefix for refs this service mints to back an
 * instance's credential envelope. Refs under this prefix are ours to manage —
 * a rename carries them, a delete retires them. Any other name means the ref
 * came from the caller via dto.secretRefId: it is a secret the user created in
 * the secrets UI, may be referenced by things we cannot see, and is never ours
 * to rename or destroy.
 */

/**
 * Metadata as given, but with what svc itself recorded under `key` (`undefined`: nothing). A client can
 * send any metadata, so these are never taken from there:
 *  - the account id decides which connection a reconnect replaces, and whether the secret goes when the connection is deleted;
 *  - the mark of a refused renewal belongs to `lastTestStatus`, which only svc compares it with;
 *  - the end of a sign-in, and whether it can be renewed, belong to the secret of that sign-in.
 */
const HAS_REFRESH_TOKEN_KEY = 'hasRefreshToken';
const OWN_KEYS = [OAUTH_ACCOUNT_ID_KEY, SIGN_IN_REFUSED_AT, SIGN_IN_ENDS_AT, HAS_REFRESH_TOKEN_KEY] as const;
type OwnKey = (typeof OWN_KEYS)[number];
function withOwn(metadata: Record<string, unknown> | null, key: OwnKey, value: unknown): Record<string, unknown> | null {
  if (metadata?.[key] === value) return metadata;
  const rest = { ...metadata };
  delete rest[key];
  return value === undefined ? rest : { ...rest, [key]: value };
}

const VENDOR_ADDRESS: Readonly<Record<string, { field: string; check: (address: unknown) => void } | undefined>> = {
  dynamics365: { field: 'dataverseUrl', check: validDataverseUrl },
  zuora: { field: 'baseUrl', check: assertZuoraUrl },
};

/** The rule of a vendor for its address, when that is new or changed. For the others the guard at egress decides. */
function assertVendorAddress(vendor: string, metadata: Record<string, unknown> | null, previous?: Record<string, unknown>): void {
  const rule = VENDOR_ADDRESS[vendor];
  const address = rule && metadata?.[rule.field];
  if (address !== undefined && address !== previous?.[rule!.field]) rule!.check(address);
}

function instanceSecretRefName(instanceName: string): string {
  return `${INSTANCE_SECRET_REF_PREFIX}${instanceName}`;
}

/** `connector_instances` (organizationId, name) uniqueness — InitialSchema. */
const UQ_CONNECTOR_INSTANCES_ORG_NAME = 'UQ_connector_instances_org_name';

/**
 * Translate a Postgres unique violation (SQLSTATE 23505) on
 * UQ_connector_instances_org_name into the 409 the controller documents.
 *
 * create() pre-checks the name on the READ REPLICA, so replica lag or a
 * concurrent create can pass that check and still lose the race at the writer.
 * Without this mapping the caller sees a raw QueryFailedError → 500 instead of
 * the same CONNECTOR_INSTANCE_NAME_CONFLICT the pre-check produces.
 */
function rethrowInstanceNameCollision(err: unknown, name: string): never {
  const pg = err as QueryFailedError & { code?: string; constraint?: string };
  if (err instanceof QueryFailedError && pg.code === '23505' && pg.constraint === UQ_CONNECTOR_INSTANCES_ORG_NAME) {
    throw new ConflictException({
      code: 'CONNECTOR_INSTANCE_NAME_CONFLICT',
      message: `A connector instance named "${name}" already exists in this organization.`,
    });
  }
  throw err;
}

/** Written by the token refresh, which renews the token at the next run when it is absent. */
const TOKEN_EXPIRY_KEY = 'accessTokenExpiresAt';

/** What a sign-in puts into the vault, under names that the form of the vendor may not have. */
const TOKENS_OF_SIGN_IN = new Set(['accessToken', 'accessTokenFor', 'refreshToken']);

/**
 * What the form of the vendor does not have, for a vault envelope that gets new credentials: the known expiry
 * belonged to the old ones. So did the tokens of a sign-in when somebody enters a token instead: they would stay
 * usable, and the next run could put the old account back (runner-104-03, runner-044-01).
 */
function withoutOldToken(vault: Record<string, unknown>, authType: ConnectorAuthTypeENUM, schema: CredentialSchemaDTO | null, supplied: Record<string, unknown>): Record<string, unknown> {
  const { [TOKEN_EXPIRY_KEY]: _expiry, ...rest } = vault;
  const isEntered = !authType.endsWith('_OAUTH2') && schema?.fields.some((f) => isVaultField(f) && supplied[f.key] !== undefined && !isCredsFieldRemoval(supplied[f.key]));
  return isEntered ? Object.fromEntries(Object.entries(rest).filter(([key]) => !TOKENS_OF_SIGN_IN.has(key))) : rest;
}

/**
 * The generic_http form has an `authType` select, so its credentials arrive with the
 * mode inside. It is not a credential: it moves next to them, and must agree with an
 * authType that is already there.
 */
function authTypeOutOfCreds(connector: Connector, creds: Record<string, unknown>, authType?: ConnectorAuthTypeENUM): { credsJson: Record<string, unknown>; authType?: ConnectorAuthTypeENUM } {
  if (connector.vendor !== 'generic_http') return { credsJson: creds, authType };
  const { authType: inCreds, ...credsJson } = creds;
  if (inCreds === undefined || isCredsFieldRemoval(inCreds)) return { credsJson, authType };
  if (authType !== undefined && inCreds !== authType) {
    throw new BadRequestException({ message: `credsJson.authType does not match authType '${authType}'. Send the same value, or only one of them.`, code: 'AUTHTYPE_MISMATCH' });
  }
  // Whether the value is one of the modes is checked by resolveEffectiveAuthType.
  return { credsJson, authType: inCreds as ConnectorAuthTypeENUM };
}

/**
 * The auth type of a stored connection. A row has none when its connector allowed only one type at the
 * time. That one stays the connector's own when it gets more (Monday, DocuSign), and is what a run
 * uses, so an edit and a test must not ask for it.
 */
const storedAuthTypeOf = (instance: ConnectorInstance, connector: Connector): ConnectorAuthTypeENUM => instance.authType ?? connector.authType;

/** One use of a connector instance by the published or the draft version of a flow. */
interface CurrentUsageRow {
  connectorInstanceId: string;
  flowId: string;
  flowName: string;
  vertexName: string;
  isPublished: boolean;
}

@Injectable()
export class ConnectorInstanceService {
  private readonly logger = new Logger(ConnectorInstanceService.name);

  constructor(
    @InjectRepository(ConnectorInstance, 'read')
    private readonly instanceRead: Repository<ConnectorInstance>,
    @InjectRepository(ConnectorInstance)
    private readonly instanceWrite: Repository<ConnectorInstance>,
    @InjectRepository(Connector, 'read')
    private readonly connectorRead: Repository<Connector>,
    @InjectRepository(ConnectorInstanceUsage, 'read')
    private readonly usageRead: Repository<ConnectorInstanceUsage>,
    private readonly events: KFEventEmitterV2,
    private readonly secretRefService: SecretRefService,
    private readonly connectorRegistry: ConnectorRegistryService,
    private readonly ssrfGuard: CredentialSsrfGuardService,
    // Credential shape/format validation + vault/metadata split were extracted
    // from this service (svc-qual-003 Task 11); create/update/test delegate here.
    private readonly credentialValidation: CredentialValidationService,
    // Last positional so test harnesses that constructed the service with the
    // pre-fix 10-arg signature still work when supplied with an 11th DataSource
    // mock; mocking out the DataSource is required because update() now wraps
    // the SecretRef rotation in dataSource.transaction (the fix for the
    // UQ_secret_refs_org_name collision on the second credsJson save).
    @InjectDataSource()
    private readonly dataSource: DataSource,
    private readonly rotatedSecrets: RotatedSecretStore,
    private readonly internal: ConnectorInstanceInternalService,
    private readonly refreshLease: ConnectorRefreshLeaseService,
  ) {}

  async listForOrg(organizationId: string): Promise<ConnectorInstance[]> {
    return this.instanceRead.find({
      where: { organizationId },
      relations: {
        connector: true,
      },
      order: { name: 'ASC' },
    });
  }

  /**
   * Another one when one of these connections gets another target or sign-in, which can also be a new value
   * of the secret that it uses. A token that svc renews is still the same sign-in (svc-016-05).
   */
  async fingerprintOf(organizationId: string, connectorInstanceIds: string[]): Promise<string> {
    const instances = await this.instanceWrite.find({ where: { organizationId, connectorInstanceId: In(connectorInstanceIds) }, order: { connectorInstanceId: 'ASC' } });
    const entered: unknown = await this.dataSource.query(`SELECT "secretRefId", max("createdAt") AS "at" FROM "secret_access_logs" WHERE "organizationId" = $1 AND "secretRefId" = ANY($2::uuid[]) AND "errorReason" = $3 GROUP BY 1 ORDER BY 1`, [
      organizationId,
      instances.flatMap((i) => i.secretRefId ?? []),
      VALUE_SET_BY_PERSON,
    ]);
    const state = [instances.map((i) => [i.connectorInstanceId, i.connectorId, i.secretRefId, i.authType, i.metadata]), entered];
    return createHash('sha256').update(JSON.stringify(state)).digest('hex');
  }

  async findById(organizationId: string, connectorInstanceId: string): Promise<ConnectorInstance> {
    const row = await this.instanceRead.findOne({
      where: { connectorInstanceId, organizationId },
      relations: {
        connector: true,
      },
    });
    if (!row) throw new NotFoundException(`ConnectorInstance ${connectorInstanceId} not found`);
    return row;
  }

  /**
   * Before the user goes to the vendor to sign in again for this connection (svc-1037-01): it must be one of
   * this vendor, in this organization, whose credentials came from a sign-in.
   */
  async assertSignInCanRenew(organizationId: string, connectorInstanceId: string, vendor: string): Promise<void> {
    const row = await this.instanceWrite.findOne({ where: { connectorInstanceId, organizationId, connector: { vendor } }, relations: { secretRef: true } });
    if (!row) throw new NotFoundException(`ConnectorInstance ${connectorInstanceId} not found`);
    if (row.secretRef?.madeFor !== SecretMadeForENUM.OAUTH) throw new SignInAgainRefusedException('SIGN_IN_ACCOUNT_UNKNOWN');
  }

  /** A row that this request has written: the replica can still have the old one, or none. */
  async findJustWritten(organizationId: string, connectorInstanceId: string): Promise<ConnectorInstance> {
    const row = await this.instanceWrite.findOne({ where: { connectorInstanceId, organizationId }, relations: { connector: true } });
    if (!row) throw new NotFoundException(`ConnectorInstance ${connectorInstanceId} not found`);
    return row;
  }

  /**
   * Resolve a vendor slug (e.g. 'adp', 's3') to its Connector definition id.
   *
   * Returns null when the vendor is unknown (0 matches) OR ambiguous (>1 Connector
   * row shares the vendor, as the Google/M365 family does — there the caller must
   * supply an explicit connectorId). Used by the Assist create_connector_instance
   * tool so the model never has to know/guess a connectorId for a vendor that has no
   * existing instance to copy it from.
   */
  async resolveConnectorIdByVendor(vendor: string): Promise<string | null> {
    const connectors = await this.connectorRead.find({ where: { vendor }, select: { connectorId: true } });
    if (connectors.length !== 1) return null;
    return connectors[0].connectorId;
  }

  /** The auth types between which a caller of `create` has to choose for this vendor; empty when there is no choice, or no single connector. */
  async authTypeChoicesByVendor(vendor: string): Promise<ConnectorAuthTypeENUM[]> {
    const connectors = await this.connectorRead.find({ where: { vendor }, select: { connectorId: true, allowedAuthTypes: true } });
    return connectors.length === 1 && connectors[0].allowedAuthTypes.length > 1 ? connectors[0].allowedAuthTypes : [];
  }

  async create(organizationId: string, dto: CreateConnectorInstanceDTO, actorUserId: string, caller: ConnectionCaller = {}): Promise<ConnectorInstance> {
    if (StringUtil.isUndefinedOrBlank(dto.name)) {
      throw new BadRequestException('name is required');
    }

    // Verify the connector exists
    const connector = await this.connectorRead.findOne({ where: { connectorId: dto.connectorId } });
    if (!connector) throw new NotFoundException(`Connector ${dto.connectorId} not found`);

    // Reject creating instances of DEPRECATED connectors (spec §11 Q2)
    if (connector.status === ConnectorStatusENUM.DEPRECATED) {
      throw new ConflictException({
        code: 'CONNECTOR_DEPRECATED',
        message: `Cannot create an instance of a deprecated connector: ${connector.displayName}. ${connector.deprecationNote ?? ''}`.trim(),
      });
    }

    // Check name uniqueness within org
    const existing = await this.instanceRead.findOne({ where: { organizationId, name: dto.name } });
    if (existing) {
      throw new ConflictException({
        code: 'CONNECTOR_INSTANCE_NAME_CONFLICT',
        message: `A connector instance named "${dto.name}" already exists in this organization.`,
      });
    }

    // Reject ambiguous: caller must provide one or neither, not both
    if (dto.credsJson !== undefined && dto.secretRefId !== undefined) {
      throw new BadRequestException('Provide either credsJson or secretRefId, not both');
    }

    // Resolve the effective authType for this instance.
    // - Multi-auth connector (allowedAuthTypes.length > 1): caller MUST supply dto.authType,
    //   and it MUST be a member of allowedAuthTypes.
    // - Single-auth connector: dto.authType is optional and ignored; the connector's authType is used.
    // - Vendor with an `authMode` field: the mode in credsJson decides (see resolveAuthMode).
    let effectiveAuthType: ConnectorAuthTypeENUM;
    if (dto.credsJson === undefined) {
      effectiveAuthType = this.resolveEffectiveAuthType(connector, dto.authType);
    } else {
      dto = { ...dto, ...authTypeOutOfCreds(connector, dto.credsJson, dto.authType) };
      const resolved = this.resolveAuthMode(connector, { explicit: dto.authType, supplied: dto.credsJson!, merged: dto.credsJson!, defaultYieldsToMode: true });
      effectiveAuthType = resolved.authType;
      dto = { ...dto, credsJson: resolved.creds };
    }

    // Validate credentials shape when credsJson is provided
    if (dto.credsJson !== undefined) {
      await this.credentialValidation.validateCredsShape(connector, effectiveAuthType, dto.credsJson);
    }

    // Google JSON-paste fallback: the user supplied (clientId, clientSecret,
    // refreshToken) only. Exchange against Google's token endpoint to capture
    // accessToken + grantedScopes BEFORE we persist. The popup OAuth path
    // persists directly through GoogleOauthService.completeCallback and never
    // reaches this method, so this hook only fires for the BYO path.
    if (dto.credsJson !== undefined && effectiveAuthType === ConnectorAuthTypeENUM.GOOGLE_OAUTH2) {
      dto = { ...dto, credsJson: await this.credentialValidation.expandGoogleOAuth2InputToEnvelope(dto.credsJson) };
    }

    // A caller-supplied secretRefId must actually name a live secret in THIS
    // org before we bind an instance to it. The only backstop otherwise is the
    // FK, which enforces global existence — a cross-org or soft-deleted id
    // persists silently and only surfaces much later as an opaque 404 when the
    // runner resolves credentials mid-run.
    if (dto.secretRefId !== undefined) {
      await this.assertMayLinkSecret(organizationId, dto.secretRefId, null, caller);
    }

    // Persist credsJson to Vault and derive metadata split.
    // generic_http with authType=NONE is a special case: no Vault SecretRef is created
    // (the instance carries no sensitive credential — secretRefId=null persists).
    const callerSecretRefId: string | null = dto.secretRefId ?? null;
    let resolvedMetadata: Record<string, unknown> | null = dto.metadata ?? null;
    // Vault payload for the SecretRef this create must mint, stashed rather than
    // written inline so the write can join the instance-save transaction below.
    let pendingVaultJson: Record<string, unknown> | null = null;

    const isNoneVaultlessMode = (connector.vendor === 'generic_http' && effectiveAuthType === ConnectorAuthTypeENUM.NONE) || effectiveAuthType === ConnectorAuthTypeENUM.OLLAMA_CONNECTION;

    if (dto.credsJson !== undefined && !isNoneVaultlessMode) {
      const { vaultJson, metadata } = this.credentialValidation.splitCredsJson(connector, effectiveAuthType, dto.credsJson);
      pendingVaultJson = vaultJson;
      // Merge caller-supplied metadata with the derived non-sensitive fields
      resolvedMetadata = { ...metadata, ...(resolvedMetadata ?? {}) };
    } else if (isNoneVaultlessMode && dto.credsJson !== undefined) {
      // NONE mode: validate the (empty) DTO shape but skip Vault write. Any
      // derived metadata from the split would be empty too; honour caller metadata as-is.
      const { metadata } = this.credentialValidation.splitCredsJson(connector, effectiveAuthType, dto.credsJson);
      resolvedMetadata = { ...metadata, ...(resolvedMetadata ?? {}) };
    }

    assertVendorAddress(connector.vendor, resolvedMetadata);

    // Only multi-auth connectors persist instance.authType — single-auth instances
    // leave the column NULL and the resolver falls back to connector.authType.
    const persistedAuthType: ConnectorAuthTypeENUM | null = connector.allowedAuthTypes.length > 1 ? effectiveAuthType : null;

    const buildRow = (secretRefId: string | null) =>
      this.instanceWrite.create({
        organizationId,
        connectorId: dto.connectorId,
        name: dto.name,
        secretRefId,
        authType: persistedAuthType,
        metadata: OWN_KEYS.reduce((metadata, key) => withOwn(metadata, key, undefined), resolvedMetadata),
        enabled: true,
        lastUsedAt: null,
        // environment defaults to PRODUCTION when omitted. lastTestStatus and
        // lastTestedAt are server-managed (not accepted on create DTOs) — a
        // freshly-created instance is always untested, so both start null.
        environment: dto.environment ?? ConnectorEnvironmentENUM.PRODUCTION,
        lastTestStatus: null,
        lastTestedAt: null,
      });

    // Persist the SecretRef and the instance row ATOMICALLY.
    //
    // The name pre-check above runs on the read replica, so replica lag or a
    // concurrent create can pass it and still lose the race at the writer's
    // UQ_connector_instances_org_name. Committing the SecretRef first (as this
    // used to) then failing the instance save left an ACTIVE orphan named
    // `connector-instance:<name>`, which then tripped UQ_secret_refs_org_name on
    // EVERY retry of the same create — the user could never create the instance
    // they just failed to create. update() already wraps its rotation for this
    // same atomicity class; create() now matches.
    //
    // Vault itself is not transactional: the value is written before the
    // transaction, and destroyed by a sweep when that rolls back.
    let instance: ConnectorInstance;
    try {
      instance =
        pendingVaultJson === null
          ? await this.dataSource.transaction((em) => em.save(ConnectorInstance, buildRow(callerSecretRefId)))
          : await this.withStoredCredentials(organizationId, dto.name, pendingVaultJson, actorUserId, async (em, store) => em.save(ConnectorInstance, buildRow(await store())));
    } catch (err) {
      rethrowInstanceNameCollision(err, dto.name);
    }

    this.events.emit('connector_instance.created', {
      connectorInstanceId: instance.connectorInstanceId,
      organizationId,
      connectorId: dto.connectorId,
      name: instance.name,
      actorUserId,
    });

    instance.connector = connector;
    return instance;
  }

  /**
   * Assert that `secretRefId` names a live SecretRef inside `organizationId`.
   *
   * The lookup is org-scoped, so a ref belonging to another tenant is
   * indistinguishable from one that does not exist — both 404, and neither
   * discloses that the id is real elsewhere. One that svc made for something else
   * is refused, unless it is what the connection has already (`current`).
   *
   * Whoever links one decides which address its value is sent to, so they need the
   * right to manage secrets, and not only connections (svc-994-04).
   */
  private async assertMayLinkSecret(organizationId: string, secretRefId: string, current: string | null, caller: ConnectionCaller): Promise<void> {
    if (secretRefId !== current && !caller.managesSecrets) throw new ForbiddenException({ code: 'SECRET_MANAGE_REQUIRED', message: 'Linking a secret to a connection also requires SECRET_MANAGE' });
    const ref = await this.secretRefService.findActiveInOrg(organizationId, secretRefId);
    if (!ref) {
      throw new NotFoundException(`SecretRef ${secretRefId} not found in this organization`);
    }
    // It would be sent to whatever the connection points to (svc-944-05, svc-951-01).
    if (secretRefId !== current && !isForAnyUse(ref)) throw new UnprocessableEntityException({ code: 'SECRET_RESERVED', message: 'This secret belongs to another connection, Assist or billing: this connection cannot use it' });
  }

  /**
   * True iff svc made the ref for a connection (`madeFor`), and so may
   * deactivate or destroy it. False for a caller-supplied ref, and
   * false when the ref cannot be read — unknown ownership is treated as "not
   * ours", because the operations this gates are irreversible.
   */
  private async isServiceOwnedSecretRef(organizationId: string, secretRefId: string, madeFor: SecretMadeForENUM[]): Promise<boolean> {
    try {
      const ref = await this.secretRefService.findActiveInOrg(organizationId, secretRefId);
      return !!ref?.madeFor && madeFor.includes(ref.madeFor);
    } catch (err) {
      this.logger.warn(`ConnectorInstanceService: could not determine ownership of SecretRef ${secretRefId} — treating it as caller-owned and leaving it untouched. Error: ${(err as Error).message}`, { organizationId, secretRefId });
      return false;
    }
  }

  /**
   * A secret that stays for another connection must not keep the name that the
   * next secret of this one gets (svc-960-01). Does nothing to one that has
   * another name, so not to that of a person.
   */
  private async leaveNameOfInstance(em: EntityManager, organizationId: string, secretRefId: string, instanceName: string): Promise<void> {
    const name = instanceSecretRefName(instanceName);
    await em.update(SecretRef, { secretRefId, organizationId, name }, { name: `${name} (${secretRefId})` });
  }

  /** svc made the secret for this connection, by a form or a sign-in, and no other one uses it: it goes when the connection leaves it. */
  private async isRetiredWithInstance(organizationId: string, secretRefId: string, connectorInstanceId: string): Promise<boolean> {
    return (await this.isServiceOwnedSecretRef(organizationId, secretRefId, [SecretMadeForENUM.CONNECTION, SecretMadeForENUM.OAUTH])) && !(await this.isUsedByAnother(organizationId, secretRefId, connectorInstanceId));
  }

  private async isUsedByAnother(organizationId: string, secretRefId: string, connectorInstanceId: string): Promise<boolean> {
    return this.instanceWrite.existsBy({ organizationId, secretRefId, connectorInstanceId: Not(connectorInstanceId) });
  }

  /**
   * Changes a connection. When somebody else changes it while this one checks and reads
   * the stored credentials, it begins again with what is there then: the row that it
   * loaded could have the secret of the old address, which must not get to the new one
   * (svc-994-03).
   *
   * New credentials are merged into the stored ones, which a run may be renewing. So they
   * take turns by the lease for that: the refresh token that the run has just spent would be
   * saved again otherwise, and the new one lost (svc-1015-01).
   */
  async update(organizationId: string, connectorInstanceId: string, dto: UpdateConnectorInstanceDTO, actorUserId: string, caller: ConnectionCaller = {}): Promise<ConnectorInstance> {
    for (let attempt = 0; attempt < MAX_UPDATE_ATTEMPTS; attempt++) {
      try {
        const credentials = dto.credsJson ?? dto.credsJsonPatch;
        const stored = credentials && (await this.instanceWrite.findOne({ where: { connectorInstanceId, organizationId } }));
        const update = () => this.updateFromStored(organizationId, connectorInstanceId, dto, actorUserId, caller, stored);
        return await (stored?.secretRefId ? this.refreshLease.runEdit(stored.secretRefId, update) : update());
      } catch (err) {
        if (!(err instanceof ConnectionChangedMeanwhile)) throw err;
      }
    }
    throw new ConflictException({ code: 'CONNECTOR_INSTANCE_CHANGED', message: 'This connection is being changed by somebody else. Nothing was saved. Try again.' });
  }

  /** Throws when the row is not what the update began with. In a transaction it is locked until that ends. */
  private async assertUnchanged(before: ConnectorInstance, em?: EntityManager): Promise<void> {
    const { connectorInstanceId, organizationId } = before;
    const where = { connectorInstanceId, organizationId };
    const now = em ? await em.findOne(ConnectorInstance, { where, lock: { mode: 'pessimistic_write' } }) : await this.instanceWrite.findOne({ where });
    if (!now) throw new NotFoundException(`ConnectorInstance ${connectorInstanceId} not found`);
    if (!isDeepStrictEqual(savedByUpdate(now), savedByUpdate(before))) throw new ConnectionChangedMeanwhile();
  }

  /** `leased`: the connection whose secret the caller holds the lease of. */
  private async updateFromStored(organizationId: string, connectorInstanceId: string, dto: UpdateConnectorInstanceDTO, actorUserId: string, caller: ConnectionCaller, leased?: Pick<ConnectorInstance, 'secretRefId'> | null): Promise<ConnectorInstance> {
    const instance = await this.instanceWrite.findOne({ where: { connectorInstanceId, organizationId }, relations: { connector: true } });
    if (!instance) throw new NotFoundException(`ConnectorInstance ${connectorInstanceId} not found`);
    if (leased && leased.secretRefId !== instance.secretRefId) throw new ConnectionChangedMeanwhile();
    // Below, `metadata` is only ever replaced as a whole.
    const before = { ...instance };
    instance.metadata = withSavedAdpRegion(instance.connector.vendor, instance.secretRefId, instance.metadata);

    // Same org-ownership gate as create(): never bind an instance to a ref we
    // cannot see in this org.
    if (dto.secretRefId !== undefined) {
      await this.assertMayLinkSecret(organizationId, dto.secretRefId, instance.secretRefId ?? null, caller);
    }

    // Name the instance carries into this call, before any rename is applied —
    // needed to tell whether the backing SecretRef is the one this service
    // created for it (and therefore whether a rename should carry it).
    const previousName = instance.name;
    const oauthAccountId = instance.metadata?.[OAUTH_ACCOUNT_ID_KEY];

    // If renaming, check uniqueness
    if (dto.name !== undefined && dto.name !== instance.name) {
      if (StringUtil.isUndefinedOrBlank(dto.name)) {
        throw new BadRequestException('name is required');
      }
      const conflict = await this.instanceRead.findOne({ where: { organizationId, name: dto.name } });
      if (conflict) {
        throw new ConflictException({
          code: 'CONNECTOR_INSTANCE_NAME_CONFLICT',
          message: `A connector instance named "${dto.name}" already exists in this organization.`,
        });
      }
      instance.name = dto.name;
    }

    const previousMetadata = instance.metadata ?? {};
    // Capture old secretRefId before potentially overwriting it
    const oldSecretRefId: string | null = instance.secretRefId ?? null;

    // Reject ambiguous: caller must provide one or neither, not both
    if (dto.credsJson !== undefined && dto.credsJsonPatch !== undefined) {
      throw new BadRequestException('Provide credsJson OR credsJsonPatch, not both');
    }

    // Equally ambiguous, and previously unguarded: `metadata` is applied
    // unconditionally further down, AFTER the credsJsonPatch arms have merged
    // and validated their result — so sending both silently replaced the
    // schema-validated merge (or the rotate arm's derived non-secret split) with
    // raw caller metadata that never passed validateMetadataPatch. Reject rather
    // than pick a winner: the caller means one of two different things and we
    // cannot tell which.
    if (dto.credsJsonPatch !== undefined && dto.metadata !== undefined) {
      throw new BadRequestException('Provide credsJsonPatch OR metadata, not both — a metadata override would discard the validated patch merge');
    }

    // A row saved before authMode decided the authType may hold the wrong one. A
    // save without credsJson never reaches the resolution below, so repair it here.
    const storedAuthType = instance.authType;
    let authTypeUnverified: Error | undefined;
    if (dto.credsJson === undefined) {
      const checked = await this.repairedAuthType(instance, dto);
      instance.authType = checked.authType;
      authTypeUnverified = checked.unreadable;
    }
    const authTypeRepaired = instance.authType !== storedAuthType;

    // An authType change is only meaningful alongside a full credsJson, because
    // the credential SHAPE varies by mode. dto.authType was consumed ONLY inside
    // the credsJson arm and rejected ONLY inside the credsJsonPatch arm, so a
    // body of just {authType} fell between them: it changed nothing, yet still
    // saved the row and emitted `connector_instance.updated`, telling the caller
    // the mode had switched when it had not.
    //
    // A caller echoing the CURRENT authType back (a form that round-trips every
    // field) is not asking for a change, so it stays accepted — only a genuine
    // mode change without credentials is rejected.
    if (dto.authType !== undefined && dto.credsJson === undefined && dto.credsJsonPatch === undefined) {
      const connector = await this.connectorRead.findOne({ where: { connectorId: instance.connectorId } });
      if (!connector) throw new NotFoundException(`Connector ${instance.connectorId} not found`);
      // Validates membership in allowedAuthTypes too — an authType-only PATCH
      // previously skipped that check entirely.
      const requestedAuthType = this.resolveEffectiveAuthType(connector, dto.authType);
      const currentAuthType = storedAuthTypeOf(instance, connector);
      if (requestedAuthType !== currentAuthType && requestedAuthType !== storedAuthType) {
        if (authTypeUnverified) throw credentialsUnreadable(authTypeUnverified);
        throw new BadRequestException('authType change requires a full credsJson (the credential shape varies by auth mode)');
      }
    }

    // Deferred SecretRef rotation. When the credsJson / credsJsonPatch branch
    // decides to rotate the envelope (write a new SecretRef row + repoint the
    // instance), it stashes the vault payload here instead of calling
    // secretRefService.create inline. We run create + markInactive + instance
    // save inside a single dataSource.transaction at save time so the partial
    // unique index UQ_secret_refs_org_name (WHERE isActive=true) doesn't see
    // two active rows for the same (orgId, name=`connector-instance:<name>`)
    // when the instance is saved twice in a row. See secretRef.service.ts
    // for the EntityManager-aware path.
    let pendingRotation: { vaultJson: Record<string, unknown> } | null = null;
    // What the rotation above started from, when it read it.
    let storedVaultJson: Record<string, unknown> | undefined;

    // No-op detection for a metadata-only fast-path PATCH. The canvas auth modal
    // re-PATCHes the whole field set on a routine save; when every patched value
    // already matches what's stored (and the request mutates nothing else), there
    // is nothing to persist — skipping the write avoids a spurious row save AND a
    // spurious `connector_instance.updated` event for consumers. Only the
    // metadata-merge arms set this true; any other mutation leaves it false so the
    // normal save+emit path runs.
    let metadataPatchIsNoOp = false;

    // Partial credential patch. Task 4 splits this into two dispatch arms:
    //
    //   - Fast path (no secrets touched): the runner schema classifies every
    //     patch key as non-vault (text / url / select / number). Apply the
    //     merge to `instance.metadata` and save — no Vault interaction. This
    //     is the "edit clientId" UX the modal does on a routine save.
    //   - Rotate path (secret touched, OR no schema registered): decrypt
    //     existing envelope, merge, validate full shape, write a new
    //     SecretRef, soft-delete old. Identical to the pre-Task-4 behavior.
    //
    // generic_http NONE is its own short-circuit (no Vault to begin with).
    if (dto.credsJsonPatch !== undefined) {
      const connector = await this.connectorRead.findOne({ where: { connectorId: instance.connectorId } });
      if (!connector) throw new NotFoundException(`Connector ${instance.connectorId} not found`);

      // Reject authType change combined with credsJsonPatch — a mode change
      // requires full credential rotation (credsJson) because the shape changes.
      if (dto.authType !== undefined) {
        throw new BadRequestException('authType change requires a full credsJson (credsJsonPatch cannot change auth mode)');
      }

      const effectiveAuthType = this.resolveEffectiveAuthType(connector, storedAuthTypeOf(instance, connector));

      // The form sends the mode along. The mode in use may be repeated, not changed.
      const patch = authTypeOutOfCreds(connector, dto.credsJsonPatch);
      if (patch.authType !== undefined && patch.authType !== effectiveAuthType) {
        throw new BadRequestException('authType change requires a full credsJson (credsJsonPatch cannot change auth mode)');
      }
      dto = { ...dto, credsJsonPatch: patch.credsJson };
      const credsJsonPatch = patch.credsJson;

      const isNoneVaultlessMode = (connector.vendor === 'generic_http' && effectiveAuthType === ConnectorAuthTypeENUM.NONE) || effectiveAuthType === ConnectorAuthTypeENUM.OLLAMA_CONNECTION;

      // Schema-driven fast-path eligibility. Vendors without a registered
      // schema (Slack, Stripe, Salesforce, Google, generic_http auth modes
      // other than NONE) can't classify field-by-field, so they always rotate.
      //
      // Discriminator handling: a field like SFTP `authMode` is non-secret
      // (`type: 'select'`) but other fields reference it via `requiredWhen`.
      // Patching a discriminator can leave the row in an incoherent state
      // (e.g. switch to `ssh_key` while vault still holds only `password`)
      // because the fast path skips the cross-field validation that would
      // catch it. Force the rotate path whenever the patch touches a
      // discriminator field — the rotate path decrypts vault, merges in the
      // full credsJson, runs the DTO-level validators that enforce the
      // `ValidateIf` constraints, and writes a fresh SecretRef.
      const schema = this.connectorRegistry.tryGetSchema(connector.vendor);
      const fieldByKey = schema ? new Map(schema.fields.map((f) => [f.key, f])) : null;
      const discriminators = schema ? discriminatorFieldKeys(schema) : null;
      const patchTouchesSecretsOrDiscriminator = fieldByKey === null ? true : Object.keys(credsJsonPatch).some((k) => isVaultField(fieldByKey.get(k)) || (discriminators?.has(k) ?? false));

      if (isNoneVaultlessMode) {
        // generic_http NONE / OLLAMA_CONNECTION: no Vault envelope. Apply patch
        // directly to metadata. No SSRF check here — the guard runs at egress
        // (resolveCredentialsEnvelope → CredentialSsrfGuardService; CONNSAVE-SSRF).
        this.logger.log('credsJsonPatch: vaultless NONE-mode metadata merge', {
          connectorInstanceId,
          organizationId,
          patchKeys: Object.keys(credsJsonPatch),
        });
        // This arm runs no shape validation, but a removal still has to be
        // legal — clearing Ollama's required `baseUrl` must 400, not save an
        // instance with no endpoint.
        if (schema) this.credentialValidation.assertRemovalsAllowed(schema, instance.metadata ?? {}, credsJsonPatch);
        const mergedMetadata = mergeCredsPatch(instance.metadata ?? {}, credsJsonPatch);
        metadataPatchIsNoOp = metadataUnchanged(instance.metadata, mergedMetadata);
        instance.metadata = mergedMetadata;
      } else if (schema && !patchTouchesSecretsOrDiscriminator) {
        // Fast path: every patch key is a non-secret schema field. Validate
        // the patch shape against the schema (no full-credsJson rebuild, no
        // vault read, no rotate). The merge lands on instance.metadata and
        // the SecretRef stays put.
        this.logger.log('credsJsonPatch: fast-path metadata merge (no vault rotation)', {
          connectorInstanceId,
          organizationId,
          patchKeys: Object.keys(credsJsonPatch),
        });
        try {
          this.assertCredsMatchAuthType(connector, effectiveAuthType, credsJsonPatch);
        } catch (err) {
          // The stored authType may be the wrong one, so the caller may be right.
          throw authTypeUnverified ? credentialsUnreadable(authTypeUnverified) : err;
        }
        await this.credentialValidation.validateMetadataPatch(connector, effectiveAuthType, schema, credsJsonPatch, instance.metadata ?? {});
        const mergedMetadata = mergeCredsPatch(instance.metadata ?? {}, credsJsonPatch);
        metadataPatchIsNoOp = metadataUnchanged(instance.metadata, mergedMetadata);
        instance.metadata = mergedMetadata;
      } else {
        // Rotate path: at least one patch key is a vault field, a
        // discriminator referenced by `requiredWhen`, or the vendor has no
        // schema. Load existing credsJson from Vault + metadata, apply
        // patch, validate (the merged shape runs through the full DTO
        // validators, which catch e.g. an SFTP authMode flip that leaves
        // the row missing its new mode's required field), rotate.
        const patchKeys = Object.keys(credsJsonPatch);
        const rotateReason: 'vault' | 'discriminator' | 'schemaless' = fieldByKey === null ? 'schemaless' : patchKeys.some((k) => isVaultField(fieldByKey.get(k))) ? 'vault' : 'discriminator';
        // Include `vendor` so a future 'schemaless' alert (vendor not yet
        // registered) is easy to pivot on — without it, oncall has to join
        // back through connectorInstanceId to find the vendor slug.
        this.logger.log('credsJsonPatch: rotating envelope on partial update', {
          connectorInstanceId,
          organizationId,
          vendor: connector.vendor,
          patchKeys,
          reason: rotateReason,
        });
        let existingVaultJson: Record<string, unknown>;
        if (!instance.secretRefId) {
          // No envelope to merge onto. create() legally persists secretRefId=null
          // when the caller supplied neither credsJson nor secretRefId (the
          // Assist create_connector_instance tool does exactly this), and
          // "patch the secret in later" is the supported way to finish such an
          // instance. Resolving a null ref would throw NotFoundException — which
          // the Vault-404 carve-out below does NOT catch — and 404 the caller
          // with 'SecretRef null not found or inactive'. Same treatment as the
          // missing-vault case: start from an empty envelope and let the patch
          // populate it; validateCredsShape still rejects an incomplete result.
          existingVaultJson = {};
        } else {
          try {
            const existingVaultJsonRaw = await this.readStoredCredentials(organizationId, instance.secretRefId);
            existingVaultJson = JSON.parse(existingVaultJsonRaw) as Record<string, unknown>;
          } catch (err) {
            // Secret missing (e.g. dev-vault reset). Treat the stored
            // vault as empty so the caller's patch can fully repopulate the secret
            // instead of blocking the re-save with an opaque 500.
            if (isSecretMissing(err)) {
              await this.assertUnchanged(before); // it can be missing because a new one took its place
              this.logger.warn(`update: secret missing on credsJsonPatch path for instance ${connectorInstanceId} — treating existing vault as empty so caller can restore credentials`);
              existingVaultJson = {};
            } else {
              throw err;
            }
          }
        }

        storedVaultJson = existingVaultJson;

        // Reconstruct full credsJson: metadata fields first, vault fields override
        // (vault is authoritative for fields that appear in both halves, e.g. SFTP host).
        // Only what the vendor's form knows takes part: see storedCreds.
        const storedMetadata = this.storedCreds(connector, effectiveAuthType, instance.metadata ?? {});
        const storedVault = this.storedCreds(connector, effectiveAuthType, existingVaultJson);
        const currentCredsJson: Record<string, unknown> = { ...storedMetadata.declared, ...storedVault.declared };

        // Apply patch on top. A removal drops the key from the rebuilt
        // envelope, so a cleared secret is genuinely absent from the new
        // SecretRef rather than written as an empty string; if the field is
        // still required, validateCredsShape below reports it missing.
        // The patch may also have switched `authMode`, and the authType must follow it.
        const { authType: mergedAuthType, creds } = this.resolveAuthMode(connector, {
          stored: storedAuthTypeOf(instance, connector),
          supplied: credsJsonPatch,
          merged: mergeCredsPatch(currentCredsJson, credsJsonPatch),
        });
        const mergedCredsJson = withoutUnchosenFields(schema, creds, credsJsonPatch);
        if (connector.allowedAuthTypes.length > 1) instance.authType = mergedAuthType;

        // Validate the merged shape — patch could produce an invalid combination.
        await this.credentialValidation.validateCredsShape(connector, mergedAuthType, mergedCredsJson);

        // Rotate: split → stash vault payload for the txn → update in-memory
        // metadata. The actual SecretRef create + instance save run in the
        // txn block below so old.isActive=false and new INSERT land atomically
        // (the partial unique index would otherwise reject the new INSERT).
        const { vaultJson, metadata } = this.credentialValidation.splitCredsJson(connector, mergedAuthType, mergedCredsJson);
        pendingRotation = { vaultJson: { ...withoutOldToken(storedVault.undeclared, mergedAuthType, schema, credsJsonPatch), ...vaultJson } };
        instance.metadata = { ...storedMetadata.undeclared, ...metadata };
      }
    }

    // Validate and persist credsJson if provided (rotation pattern)
    if (dto.credsJson !== undefined) {
      const connector = await this.connectorRead.findOne({ where: { connectorId: instance.connectorId } });
      if (!connector) throw new NotFoundException(`Connector ${instance.connectorId} not found`);

      // Determine the effective authType for the update. If the caller supplied
      // dto.authType on a multi-auth connector, that's the new authType (instance
      // changes auth mode). Otherwise we re-use the existing instance.authType
      // (multi-auth) or fall back to connector.authType (single-auth).
      const supplied = authTypeOutOfCreds(connector, dto.credsJson, dto.authType);
      let effectiveAuthType = this.resolveEffectiveAuthType(connector, supplied.authType ?? storedAuthTypeOf(instance, connector));

      // "Leave blank to keep existing" (partial multi-secret update): a caller may
      // send a full credsJson that OMITS unchanged secret fields it cannot see —
      // e.g. the web modal replaces the mTLS cert+key but leaves Client Secret blank,
      // because secret values are never sent to the browser. Overlay dto.credsJson on
      // the existing decrypted envelope so omitted fields keep their current value.
      // This mirrors testInstance(), which merges before probing — that inconsistency
      // is exactly why "Test connection" passed but Save 400'd on the required
      // clientSecret. Google is exempt: its credsJson path is a fresh 3-field paste
      // that gets expanded wholesale (merging a prior envelope would corrupt it).
      let effectiveCredsJson: Record<string, unknown> = supplied.credsJson;
      const storedMetadata = this.storedCreds(connector, effectiveAuthType, instance.metadata ?? {});
      let undeclaredVault: Record<string, unknown> = {};
      if (instance.secretRefId && effectiveAuthType !== ConnectorAuthTypeENUM.GOOGLE_OAUTH2) {
        let existingEnvelope: Record<string, unknown>;
        try {
          const existingEnvelopeRaw = await this.readStoredCredentials(organizationId, instance.secretRefId);
          existingEnvelope = JSON.parse(existingEnvelopeRaw) as Record<string, unknown>;
        } catch (err) {
          // Secret missing. Treat stored vault as empty so the
          // caller can re-save credentials without an opaque 500 blocking them.
          if (isSecretMissing(err)) {
            await this.assertUnchanged(before); // it can be missing because a new one took its place
            this.logger.warn(`update: secret missing on credsJson path for instance ${connectorInstanceId} — treating existing vault as empty so caller can restore credentials`);
            existingEnvelope = {};
          } else {
            throw err;
          }
        }
        storedVaultJson = existingEnvelope;
        const storedVault = this.storedCreds(connector, effectiveAuthType, existingEnvelope);
        undeclaredVault = withoutOldToken(storedVault.undeclared, effectiveAuthType, this.connectorRegistry.tryGetSchema(connector.vendor), supplied.credsJson);
        effectiveCredsJson = { ...storedMetadata.declared, ...storedVault.declared, ...supplied.credsJson };
      }
      ({ authType: effectiveAuthType, creds: effectiveCredsJson } = this.resolveAuthMode(connector, {
        explicit: supplied.authType,
        stored: storedAuthTypeOf(instance, connector),
        supplied: supplied.credsJson,
        merged: effectiveCredsJson,
      }));
      const chosenCreds = withoutUnchosenFields(this.connectorRegistry.tryGetSchema(connector.vendor), effectiveCredsJson, supplied.credsJson);
      for (const key of Object.keys(effectiveCredsJson)) if (!(key in chosenCreds)) delete storedMetadata.declared[key];
      effectiveCredsJson = chosenCreds;

      await this.credentialValidation.validateCredsShape(connector, effectiveAuthType, effectiveCredsJson);

      // Same Google expansion hook as create(). On update, the user pasted a
      // fresh 3-field input; we exchange it for the full envelope before split.
      // Bound to a local because reassigning dto loses the !== undefined
      // narrowing TypeScript inferred at the if-statement.
      const credsJsonForSplit: Record<string, unknown> = effectiveAuthType === ConnectorAuthTypeENUM.GOOGLE_OAUTH2 ? await this.credentialValidation.expandGoogleOAuth2InputToEnvelope(supplied.credsJson) : effectiveCredsJson;

      const isNoneVaultlessMode = (connector.vendor === 'generic_http' && effectiveAuthType === ConnectorAuthTypeENUM.NONE) || effectiveAuthType === ConnectorAuthTypeENUM.OLLAMA_CONNECTION;

      if (isNoneVaultlessMode) {
        // Switching to NONE mode (or persisting a NONE update): no Vault write.
        // The old SecretRef is left for the soft-delete pass below.
        const { metadata } = this.credentialValidation.splitCredsJson(connector, effectiveAuthType, credsJsonForSplit);
        instance.secretRefId = null;
        if (dto.metadata === undefined) {
          instance.metadata = { ...storedMetadata.declared, ...storedMetadata.undeclared, ...metadata };
        }
      } else {
        const { vaultJson, metadata } = this.credentialValidation.splitCredsJson(connector, effectiveAuthType, credsJsonForSplit);

        // Stash for the rotation txn below. secretRefService.create + the
        // instance save + markInactive of the old ref all run atomically so
        // the partial unique index UQ_secret_refs_org_name doesn't reject the
        // new SecretRef INSERT on a second consecutive save.
        pendingRotation = { vaultJson: { ...undeclaredVault, ...vaultJson } };

        // Merge derived metadata in memory now (the row save still happens
        // below, either inside the rotation txn or in the non-rotation save).
        //
        // Order matters — existing metadata first, derived (from new credsJson)
        // overlays on top. The previous order had derived first and existing
        // overlaying it, which silently dropped user-supplied non-secret
        // changes (e.g. accessKeyId rotation paired with secret rotation
        // would persist the new vault secret but leave the old AKID in
        // metadata — mismatched IAM credentials, AWS rejects). bug #25.
        if (dto.metadata === undefined) {
          instance.metadata = { ...storedMetadata.declared, ...storedMetadata.undeclared, ...metadata };
        }
      }

      // Persist the new authType only on multi-auth connectors.
      if (connector.allowedAuthTypes.length > 1) {
        instance.authType = effectiveAuthType;
      }
    }

    if (dto.secretRefId !== undefined) instance.secretRefId = dto.secretRefId;
    if (dto.enabled !== undefined) instance.enabled = dto.enabled;
    if (dto.metadata !== undefined) instance.metadata = withSavedAdpRegion(instance.connector.vendor, oldSecretRefId, dto.metadata);

    assertVendorAddress(instance.connector.vendor, instance.metadata, previousMetadata);
    if (oldSecretRefId !== null && (pendingRotation !== null || instance.secretRefId === oldSecretRefId)) {
      const rotated = await this.secretsForNewAddress(instance, previousMetadata, storedVaultJson, pendingRotation?.vaultJson, dto.credsJson ?? dto.credsJsonPatch ?? {}, oldSecretRefId);
      if (rotated) pendingRotation = { vaultJson: rotated };
    }

    // Task 14 — env + lastTest fields. These are label/audit columns, no rotation
    // semantics. Caller passes them explicitly; omit = keep existing.
    if (dto.environment !== undefined) instance.environment = dto.environment;
    if (dto.lastTestStatus !== undefined) {
      instance.lastTestStatus = dto.lastTestStatus ?? null;
    }
    if (dto.lastTestedAt !== undefined) {
      instance.lastTestedAt = dto.lastTestedAt ? new Date(dto.lastTestedAt) : null;
    }

    // Credentials changed by hand can belong to another account, so a reconnect of the old one must not find this connection.
    const credsChanged = pendingRotation !== null || instance.secretRefId !== oldSecretRefId || (dto.credsJsonPatch !== undefined && !metadataPatchIsNoOp);
    instance.metadata = withOwn(instance.metadata, OAUTH_ACCOUNT_ID_KEY, credsChanged && oauthAccountId ? null : oauthAccountId);
    // The last test, or the refused renewal, was of other credentials.
    const hasNewSecret = pendingRotation !== null || instance.secretRefId !== oldSecretRefId;
    if (hasNewSecret && dto.lastTestStatus === undefined) Object.assign(instance, { lastTestStatus: null, lastTestedAt: null });
    for (const key of [SIGN_IN_ENDS_AT, HAS_REFRESH_TOKEN_KEY] as const) instance.metadata = withOwn(instance.metadata, key, hasNewSecret ? undefined : previousMetadata[key]);
    instance.metadata = withOwn(instance.metadata, SIGN_IN_REFUSED_AT, hasNewSecret || dto.lastTestStatus !== undefined ? undefined : previousMetadata[SIGN_IN_REFUSED_AT]);

    // No-op short-circuit: a metadata-only fast-path PATCH whose merged metadata
    // equals what's already stored AND which mutates nothing else. Skip the row
    // save and the `connector_instance.updated` emit entirely — there is no state
    // change to persist or notify on. Guarded conservatively: only fires when the
    // request carried a credsJsonPatch that no-op'd and NO other field
    // (rename / enabled / metadata override / env / lastTest* / secretRefId /
    // credsJson rotation) touched the row.
    const onlyCredsJsonPatchProvided =
      dto.name === undefined && dto.secretRefId === undefined && dto.enabled === undefined && dto.metadata === undefined && dto.environment === undefined && dto.lastTestStatus === undefined && dto.lastTestedAt === undefined && dto.credsJson === undefined;
    if (metadataPatchIsNoOp && !authTypeRepaired && pendingRotation === null && onlyCredsJsonPatchProvided) {
      this.logger.log('credsJsonPatch: no-op metadata patch — skipping save + event', { connectorInstanceId, organizationId });
      return instance;
    }

    // Persist. Two paths:
    //
    //   - Rotation path (`pendingRotation` set by the credsJson / credsJsonPatch
    //     rotate arms above): wrap markInactive(old) + the insert of the new ref
    //     + instance save in a single dataSource.transaction. The old ref must
    //     flip to isActive=false in the SAME txn the new ref is inserted,
    //     otherwise the partial unique index UQ_secret_refs_org_name rejects
    //     the new INSERT (the second consecutive credsJson save bug).
    //
    //   - Non-rotation path (any other update — enabled, environment,
    //     lastTestStatus, rename, fast-path credsJsonPatch that only mutates
    //     metadata, etc.): saves the row alone.
    //
    // Both save only if nobody else has changed the row (assertUnchanged).
    //
    // The value is in Vault before the transaction begins, so an outage of Vault
    // changes nothing here.
    // Is the ref being rotated out one WE minted, or the user's own secret
    // linked in via dto.secretRefId? Everything below that retires the old ref
    // — the in-txn markInactive and the post-commit softDelete — applies only to
    // ours, whether a form, a sign-in or another secret takes its place. Retiring a user's secret because they re-saved a connector's
    // credentials would deactivate it in the secrets UI, and softDelete's hard
    // branch (see delete()) would purge it from Vault irreversibly.
    //
    // Skipping markInactive for a user-owned ref is also correct on its own
    // terms: that call exists to free the (orgId, name) slot for the new
    // `connector-instance:<name>` row, and a user-named ref never occupied it.
    //
    // Nor one that another connection was linked to before that was refused
    // (svc-951-01): it would lose its credentials (svc-034-09).
    const oldSecretRefIsOurs = oldSecretRefId !== null && (await this.isRetiredWithInstance(organizationId, oldSecretRefId, connectorInstanceId));
    const freeOldSecretRef = async (em: EntityManager): Promise<void> => {
      if (oldSecretRefId === null) return;
      if (oldSecretRefIsOurs) await this.secretRefService.markInactive(em, organizationId, oldSecretRefId, actorUserId);
      else await this.leaveNameOfInstance(em, organizationId, oldSecretRefId, previousName);
    };

    let saved: ConnectorInstance;
    if (pendingRotation) {
      const rotationVaultJson = pendingRotation.vaultJson;
      try {
        saved = await this.withStoredCredentials(organizationId, instance.name, rotationVaultJson, actorUserId, async (em, store) => {
          // 1. Flip the old SecretRef inactive inside the txn (skipped when
          //    there is none, or when it is the user's own secret). This frees
          //    up the (orgId, name) slot under the partial unique index.
          await freeOldSecretRef(em);

          // 2. Insert the new SecretRef (row + audit; the value is in Vault already).
          // 3. Repoint the in-memory instance at the new secret and save.
          instance.secretRefId = await store();
          const { refreshToken } = rotationVaultJson;
          if (oldSecretRefId !== null && refreshToken && refreshToken === storedVaultJson?.refreshToken) await this.secretRefService.takeAgeOf(em, organizationId, instance.secretRefId, oldSecretRefId);
          // After the secrets: a reconnect takes them in that order too.
          await this.assertUnchanged(before, em);
          return em.save(ConnectorInstance, instance);
        });
      } catch (err) {
        if (err instanceof ConnectionChangedMeanwhile) throw err;
        await this.assertUnchanged(before); // the old secret can be gone because of the other change
        // Txn rolled back: the old ref is still active, and the new value is swept.
        this.logger.error(`ConnectorInstanceService.update: rotation txn failed; old SecretRef ${oldSecretRefId} remains active. Error: ${(err as Error).message}`, {
          connectorInstanceId,
          organizationId,
          oldSecretRefId,
        });
        throw err;
      }
    } else {
      // Non-rotation path. The secret changes here too: another one was linked, or
      // the connection needs none any more. The old one must free the name of this
      // connection, or its next rotation is refused (svc-033-04).
      saved = await this.dataSource.transaction(async (em) => {
        if (instance.secretRefId !== oldSecretRefId) await freeOldSecretRef(em);
        await this.assertUnchanged(before, em);
        return em.save(ConnectorInstance, instance);
      });
    }

    // Post-commit: best-effort vault cleanup of the OLD ref. softDelete is
    // idempotent on an already-inactive row — it sees isActive=false (we
    // flipped it in the txn), checks bindings, and either no-ops the save
    // (bindings exist) or hard-removes the row + vault.delete (no bindings).
    // Failure here is logged and swallowed — the new ref is already live;
    // the old vault entry becomes an orphan for background cleanup, not a
    // blocker.
    if (oldSecretRefId !== null && oldSecretRefIsOurs && oldSecretRefId !== saved.secretRefId) {
      try {
        await this.secretRefService.softDelete(organizationId, oldSecretRefId, actorUserId);
      } catch (err) {
        this.logger.warn(`ConnectorInstanceService.update: vault cleanup of old SecretRef ${oldSecretRefId} failed — orphaned. Error: ${(err as Error).message}`, { connectorInstanceId, organizationId, oldSecretRefId });
      }
    }

    // A rename must carry the SecretRef this service created to back the
    // instance. Left behind, the ref keeps the name `connector-instance:<old>`
    // and a later create() reusing the old INSTANCE name — which passes the
    // instances-only uniqueness check — collides on UQ_secret_refs_org_name and
    // fails with the confusing "A secret with that name already exists" 409.
    //
    // Only refs following this service's naming convention are touched: a ref
    // the caller supplied via dto.secretRefId may be shared with other
    // instances or flows, and renaming someone else's secret is not ours to do.
    // The rotation path above already minted its new ref under the NEW name, so
    // the convention check is naturally false there and nothing happens twice.
    //
    // Best-effort: an instance rename must not fail because the target secret
    // name is taken (that would surface a secret-namespace collision as a
    // confusing 409 on a plain rename). Failure just leaves today's behaviour.
    if (dto.name !== undefined && dto.name !== previousName && saved.secretRefId) {
      await this.renameBackingSecretRefIfOwned(organizationId, saved.secretRefId, previousName, dto.name, actorUserId, connectorInstanceId);
    }

    this.events.emit('connector_instance.updated', {
      connectorInstanceId: saved.connectorInstanceId,
      organizationId,
      actorUserId,
    });

    return saved;
  }

  /** Rename the instance-owned SecretRef alongside its instance. Best-effort. */
  private async renameBackingSecretRefIfOwned(organizationId: string, secretRefId: string, previousName: string, newName: string, actorUserId: string, connectorInstanceId: string): Promise<void> {
    try {
      const ref = await this.secretRefService.findActiveInOrg(organizationId, secretRefId);
      if (!ref || ref.name !== instanceSecretRefName(previousName)) return;
      await this.secretRefService.update(organizationId, secretRefId, { name: instanceSecretRefName(newName) }, actorUserId);
    } catch (err) {
      this.logger.warn(`ConnectorInstanceService.update: renaming backing SecretRef ${secretRefId} to follow instance rename failed — the old name stays reserved. Error: ${(err as Error).message}`, { connectorInstanceId, organizationId, secretRefId });
    }
  }

  /**
   * Returns usage information for connector instances in an org.
   *
   * Implementation: denormalized junction (spec §3.2 option b). JOINs
   * connector_instance_usages → flows; filters junction rows to those whose
   * flowVersionId matches the flow's publishedVersionId or draftVersionId
   * (stale rows for orphaned versions are ignored). Grouping is done in JS.
   *
   * Junction rows are maintained by FlowVersionService.createNewVersion in
   * the same transaction as the version save, so this query is always
   * consistent with the flow graph.
   */
  async listUsage(organizationId: string, connectorInstanceIds?: string[]): Promise<ConnectorInstanceUsageDTO[]> {
    // An explicitly-supplied but empty id list means "these zero instances",
    // not "all of them". `?ids=,,` parses to [] in the controller; falling
    // through to the unfiltered query would report usage for every instance in
    // the org — the opposite of what was asked, and a much wider answer than
    // the caller's permissions check anticipated.
    if (connectorInstanceIds !== undefined && connectorInstanceIds.length === 0) return [];

    // Resolve the set of instance IDs we're reporting on. The id filter is
    // pushed into SQL via `In(...)` (org predicate preserved — PATTERN-ORGSCOPE)
    // rather than loading every org instance and filtering in memory.
    const hasIdFilter = connectorInstanceIds !== undefined && connectorInstanceIds.length > 0;
    const instances = await this.instanceRead.find({
      where: hasIdFilter ? { organizationId, connectorInstanceId: In(connectorInstanceIds) } : { organizationId },
    });

    if (instances.length === 0) return [];

    const instanceIdSet = instances.map((i) => i.connectorInstanceId);

    const rawRows = await this.currentUsage(this.usageRead.manager, organizationId, instanceIdSet);

    return this.groupUsage(instanceIdSet, rawRows);
  }

  /**
   * Uses by the version a flow has published and by its draft. The rows of older
   * versions and of deleted flows stay in the table, but no longer count.
   */
  private currentUsage(manager: EntityManager, organizationId: string, connectorInstanceIds: string[]): Promise<CurrentUsageRow[]> {
    const sql = `
      SELECT
        u."connectorInstanceId",
        u."flowId",
        f."name" AS "flowName",
        u."vertexName",
        u."flowVersionId" = f."publishedVersionId" AS "isPublished"
      FROM connector_instance_usages u
      JOIN flows f ON f."flowId" = u."flowId" AND f."organizationId" = u."organizationId"
      WHERE u."organizationId" = $1
        AND u."connectorInstanceId" = ANY($2::uuid[])
        AND u."flowVersionId" IN (f."publishedVersionId", f."draftVersionId")
        AND f."deletedDate" IS NULL
    `;
    return manager.query<CurrentUsageRow[]>(sql, [organizationId, connectorInstanceIds]);
  }

  /** Groups rows by (connectorInstanceId, flowId); the published version and the draft count once. */
  private groupUsage(instanceIdSet: string[], rawRows: CurrentUsageRow[]): ConnectorInstanceUsageDTO[] {
    const usageMap = new Map<string, Map<string, { flowName: string; vertexNames: Set<string> }>>();
    for (const id of instanceIdSet) {
      usageMap.set(id, new Map());
    }
    for (const row of rawRows) {
      const byFlow = usageMap.get(row.connectorInstanceId);
      if (!byFlow) continue;
      if (!byFlow.has(row.flowId)) {
        byFlow.set(row.flowId, { flowName: row.flowName, vertexNames: new Set() });
      }
      byFlow.get(row.flowId)!.vertexNames.add(row.vertexName);
    }

    return instanceIdSet.map((id) => {
      const byFlow = usageMap.get(id)!;
      const flows: ConnectorInstanceUsageFlowDTO[] = [...byFlow.entries()].map(([flowId, { flowName, vertexNames }]) => ({
        flowId,
        flowName,
        vertexNames: [...vertexNames],
      }));
      const dto = new ConnectorInstanceUsageDTO();
      dto.connectorInstanceId = id;
      dto.flowCount = flows.length;
      dto.flows = flows;
      return dto;
    });
  }

  async delete(organizationId: string, connectorInstanceId: string, actorUserId: string, bypassUsageCheck: boolean = false): Promise<void> {
    const instance = await this.dataSource.transaction(async (em) => {
      const row = await em.findOne(ConnectorInstance, { where: { connectorInstanceId, organizationId }, lock: { mode: 'pessimistic_write' } });
      if (!row) throw new NotFoundException(`ConnectorInstance ${connectorInstanceId} not found`);

      // bypassUsageCheck is the forced delete of an ORG_DEPENDENCY_GRAPH_ADMIN: it may
      // break a draft, but not a flow that is live (D19).
      const usage = await this.currentUsage(em, organizationId, [connectorInstanceId]);
      const blocking = bypassUsageCheck ? usage.filter((u) => u.isPublished) : usage;
      if (blocking.length > 0) {
        const [{ flowCount, flows }] = this.groupUsage([connectorInstanceId], blocking);
        throw new ConflictException({
          code: 'CONNECTOR_INSTANCE_IN_USE',
          message: `Connector instance is still referenced by ${flowCount} ${bypassUsageCheck ? 'published ' : ''}flow(s); disable it or remove the references first.`,
          flows,
        });
      }

      // What is left are the links of older versions, which would block the delete (FK
      // RESTRICT). The versions themselves stay.
      await em.delete(ConnectorInstanceUsage, { organizationId, connectorInstanceId });
      await em.delete(ConnectorInstance, { organizationId, connectorInstanceId });
      if (row.secretRefId) await this.leaveNameOfInstance(em, organizationId, row.secretRefId, row.name);
      return row;
    });
    const retiredSecretRefId = instance.secretRefId ?? null;

    // SECURITY (S10): revoke the OAuth token at the provider, now that the row is gone
    // for certain: a token cannot be un-revoked if the delete is refused (svc-034-01).
    // Best-effort, and before the secret below is retired, because it reads the token.
    // Another connection can use the same secret: then its token must go on working.
    const secretInUse = retiredSecretRefId !== null && (await this.instanceWrite.existsBy({ organizationId, secretRefId: retiredSecretRefId }));
    if (!secretInUse) await this.revokeOAuthTokenIfApplicable(instance, organizationId);

    // Retire the backing SecretRef. Provider-side revocation above covers only
    // three (vendor, authType) pairs; for every other auth type this is the ONLY
    // thing that stops the credential being decryptable from Vault after the
    // user deleted the connector. It also frees the (orgId, name) slot under the
    // partial unique index UQ_secret_refs_org_name — an orphan left isActive=true
    // makes re-creating an instance under the same name fail with a misleading
    // "A secret with that name already exists" 409.
    //
    // ONLY refs that svc made for a connection, typed in or by OAuth. Do NOT
    // lean on softDelete being "binding-aware" to protect a user's secret: its
    // retain branch counts FlowSecretBinding rows, and the sole writer of those
    // is flow.service.ts (flow → secret VARIABLE bindings). A connector instance
    // pointing at a ref creates no binding row, so a user-created secret linked
    // via dto.secretRefId — the path credentialValidation REQUIRES for
    // BEARER/BASIC_AUTH/NONE — would count 0 bindings and take softDelete's HARD
    // branch: row removal plus kvDeleteMetadata, the deliberately irreversible
    // all-versions Vault purge. Ownership has to be decided here, before the call.
    //
    // Matched on that rather than this instance's current name so a ref
    // stranded under an older instance name (renames did not carry the ref until
    // recently) is still retired.
    //
    // AFTER the remove, never before: connector_instances.secretRefId is a
    // ManyToOne with onDelete RESTRICT, so hard-deleting the ref while the
    // instance row still points at it would violate the FK.
    //
    // Best-effort throughout: the instance row is already gone, so neither the
    // ownership lookup nor the retirement may fail the user's delete. An
    // unreadable ref means unknown ownership, which means leave it alone.
    if (retiredSecretRefId !== null && !secretInUse && (await this.isServiceOwnedSecretRef(organizationId, retiredSecretRefId, [SecretMadeForENUM.CONNECTION, SecretMadeForENUM.OAUTH]))) {
      try {
        await this.secretRefService.softDelete(organizationId, retiredSecretRefId, actorUserId);
      } catch (err) {
        this.logger.warn(`ConnectorInstanceService.delete: retiring SecretRef ${retiredSecretRefId} failed — credential may remain live in Vault and its name reserved. Error: ${(err as Error).message}`, {
          connectorInstanceId,
          organizationId,
          secretRefId: retiredSecretRefId,
        });
      }
    }

    this.events.emit('connector_instance.deleted', {
      connectorInstanceId,
      organizationId,
      actorUserId,
    });
  }

  /**
   * Attempt to revoke OAuth tokens at the provider for connectors that use
   * OAuth2. Called just after the ConnectorInstance row is removed.
   *
   * Coverage (first three highest-traffic OAuth2 connectors per security audit S10):
   *   - Google   (authType=GOOGLE_OAUTH2)  — revoke refresh token
   *   - Slack    (authType=BOT_TOKEN)      — revoke bot token via auth.revoke
   *   - Airtable (authType=AIRTABLE_OAUTH2) — revoke access token
   *
   * Best-effort: any error is logged as a warning and swallowed so the delete
   * always completes. A revocation 4xx/5xx must not leave the user with an
   * undeletable connector instance.
   */
  private async revokeOAuthTokenIfApplicable(instance: ConnectorInstance, organizationId: string): Promise<void> {
    // Resolve effective authType: instance.authType (multi-auth override) or
    // connector.authType (single-auth singleton). For revocation we need the
    // connector row to resolve the vendor when authType is null.
    const connector = await this.connectorRead.findOne({ where: { connectorId: instance.connectorId } });
    if (!connector) {
      // Connector catalog row is missing — nothing to revoke.
      return;
    }

    const effectiveAuthType = storedAuthTypeOf(instance, connector);

    // Which arm owns this instance? Matched on BOTH vendor and authType — see
    // REVOCATION_ARMS for why authType alone is a credential-egress bug.
    const arm = REVOCATION_ARMS.find((a) => a.vendor === connector.vendor && a.authType === effectiveAuthType);

    if (!arm) {
      // A vendor that shares a revocable authType but owns no arm is the exact
      // shape of the telegram/slack hazard. Staying silent here is how the next
      // such vendor would go unnoticed, so say so — but still skip the call.
      if (REVOCABLE_AUTH_TYPES.has(effectiveAuthType)) {
        this.logger.warn(
          `OAuth revocation skipped for ConnectorInstance ${instance.connectorInstanceId}: vendor '${connector.vendor}' has no revocation arm for authType=${effectiveAuthType}. Its credential is NOT revoked at the provider; add a vendor arm if this vendor supports revocation.`,
        );
      }
      return;
    }

    // Resolve the Vault secret to extract the token to revoke.
    if (!instance.secretRefId) return;

    let vaultJson: Record<string, unknown>;
    try {
      // The newest token may not have reached the vault yet.
      const raw = await this.rotatedSecrets.newest(instance.secretRefId, await this.secretRefService.resolve(organizationId, instance.secretRefId));
      vaultJson = JSON.parse(raw) as Record<string, unknown>;
    } catch (err) {
      this.logger.warn(`OAuth revocation skipped for ConnectorInstance ${instance.connectorInstanceId}: could not resolve vault secret — ${(err as Error).message}`);
      return;
    }

    try {
      switch (arm.vendor) {
        case 'google': {
          // Google: revoke the refresh token (or access token as fallback).
          // POST https://oauth2.googleapis.com/revoke  (token in the FORM BODY)
          // Revoking the refresh token invalidates all derived access tokens.
          const token = (typeof vaultJson['refreshToken'] === 'string' ? vaultJson['refreshToken'] : vaultJson['accessToken']) as string | undefined;
          if (!token) {
            this.logger.warn(`OAuth revocation skipped for Google ConnectorInstance ${instance.connectorInstanceId}: no token in vault`);
            return;
          }
          // The token rides in the body, NOT the query string: a URL is echoed
          // into proxy access logs, HTTP-client instrumentation and any error
          // message that embeds the request URL, all of which would then hold a
          // live refresh token. Google documents both forms; this is the safe
          // one and matches how the Slack/Airtable arms carry theirs (headers).
          const googleResp = await fetchNoRedirect('https://oauth2.googleapis.com/revoke', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: `token=${encodeURIComponent(token)}`,
            // Best-effort revocation must not hang the delete on a slow/hung
            // provider — bound it (PATTERN-ABORT). The outer catch swallows the
            // resulting AbortError as just another "revocation failed" warning.
            signal: AbortSignal.timeout(OAUTH_REVOKE_TIMEOUT_MS),
          });
          if (!googleResp.ok) {
            this.logger.warn(`Google token revocation returned ${googleResp.status} for ConnectorInstance ${instance.connectorInstanceId}`);
          } else {
            this.logger.log(`Revoked Google OAuth2 token for ConnectorInstance ${instance.connectorInstanceId}`);
          }
          break;
        }

        case 'slack': {
          // Slack: revoke the bot token via the auth.revoke API method.
          // POST https://slack.com/api/auth.revoke
          // Authorization: Bearer <token>
          const botToken = vaultJson['botToken'] as string | undefined;
          if (!botToken) {
            this.logger.warn(`OAuth revocation skipped for Slack ConnectorInstance ${instance.connectorInstanceId}: no botToken in vault`);
            return;
          }
          const slackResp = await fetchNoRedirect('https://slack.com/api/auth.revoke', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${botToken}`,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            signal: AbortSignal.timeout(OAUTH_REVOKE_TIMEOUT_MS),
          });
          if (!slackResp.ok) {
            this.logger.warn(`Slack auth.revoke returned ${slackResp.status} for ConnectorInstance ${instance.connectorInstanceId}`);
          } else {
            const body = (await slackResp.json()) as Record<string, unknown>;
            if (body['ok']) {
              this.logger.log(`Revoked Slack bot token for ConnectorInstance ${instance.connectorInstanceId}`);
            } else {
              this.logger.warn(`Slack auth.revoke returned ok=false (${String(body['error'])}) for ConnectorInstance ${instance.connectorInstanceId}`);
            }
          }
          break;
        }

        case 'airtable': {
          // Airtable: revoke the access token.
          // DELETE https://airtable.com/oauth2/v1/token/revoke
          // with the access token in the Authorization header as a Bearer.
          const accessToken = vaultJson['accessToken'] as string | undefined;
          if (!accessToken) {
            this.logger.warn(`OAuth revocation skipped for Airtable ConnectorInstance ${instance.connectorInstanceId}: no accessToken in vault`);
            return;
          }
          const airtableResp = await fetchNoRedirect('https://airtable.com/oauth2/v1/token/revoke', {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${accessToken}` },
            signal: AbortSignal.timeout(OAUTH_REVOKE_TIMEOUT_MS),
          });
          if (!airtableResp.ok) {
            this.logger.warn(`Airtable token revocation returned ${airtableResp.status} for ConnectorInstance ${instance.connectorInstanceId}`);
          } else {
            this.logger.log(`Revoked Airtable OAuth2 token for ConnectorInstance ${instance.connectorInstanceId}`);
          }
          break;
        }
      }
    } catch (err) {
      // Best-effort: network failures, DNS errors, timeouts must not block
      // the delete. Warn and continue.
      this.logger.warn(`OAuth revocation failed for ConnectorInstance ${instance.connectorInstanceId} (authType=${effectiveAuthType}): ${(err as Error).message}`);
    }
  }

  /**
   * Test an existing connector instance's credentials, optionally overriding
   * individual fields via `credsJsonPatch`.
   *
   * Edit-mode UX path — mirrors the vault-merge logic from the `update()`
   * rotate arm so the test adapter receives the same merged credsJson shape
   * that a full rotation would produce. This lets the canvas auth modal's
   * "Test connection" button work without forcing the user to re-type every
   * secret field.
   *
   * Flow:
   *   1. Load the instance (org-scoped → 404 for cross-org attempts).
   *   2. Resolve the Connector row to get vendor + effectiveAuthType.
   *   3. Resolve the stored vault via secretRefService.resolve().
   *   4. Merge: { metadata, ...vault }, without what svc stores for itself
   *      (storedCreds), overlaid by credsJsonPatch — patch
   *      wins, and a patched `''`/`null` CLEARS the field (mergeCredsPatch)
   *      so the probe sees exactly what a Save of the same patch would store.
   *   5. Delegate to ConnectorRegistryService.validateAndRun() which shape-
   *      validates then calls the runner test adapter.
   *   6. Return the CredentialTestResponseDTO (same shape as the create-mode
   *      test endpoint). No persistence.
   *
   * Throws:
   *   - NotFoundException  when the instance doesn't exist in this org.
   *   - NotFoundException  when the connector catalog row is missing.
   *   - BadRequestException when the merged shape fails schema validation.
   *   - MethodNotAllowedException when the vendor has testable=false.
   *
   * Edge case — user toggled authMode AND left the new mode's secret blank:
   * the merged shape will be missing the now-required secret field, which
   * `validateAndRun` catches as a 400 (the same behaviour create-mode would
   * produce for an incomplete payload). This is intentional — an incoherent
   * authMode-change-with-no-new-secret is a genuine user error.
   *
   * Security: org-scoping enforced at step 1 via `findOne({ where: { organizationId } })`.
   * vault payload and merged credsJson are NEVER logged or returned to the caller.
   */
  async testInstance(organizationId: string, connectorInstanceId: string, credsJsonPatch: Record<string, unknown>): Promise<CredentialTestResponseDTO> {
    const start = Date.now();
    const instance = await this.instanceRead.findOne({
      where: { connectorInstanceId, organizationId },
    });
    if (!instance) throw new NotFoundException(`ConnectorInstance ${connectorInstanceId} not found`);

    const connector = await this.connectorRead.findOne({ where: { connectorId: instance.connectorId } });
    if (!connector) throw new NotFoundException(`Connector ${instance.connectorId} not found`);

    // Throws on a disallowed vendor/authType pair.
    const authType = this.resolveEffectiveAuthType(connector, storedAuthTypeOf(instance, connector));
    const vendor = connector.vendor;
    instance.metadata = withSavedAdpRegion(vendor, instance.secretRefId, instance.metadata);

    // Build merged credsJson: stored metadata + vault (when present) + caller patch.
    // Vault is authoritative for any key that appears in both metadata and vault
    // (same merge order as the rotate arm in update()). The caller patch wins
    // over both so user-typed overrides take effect.
    let mergedCredsJson: Record<string, unknown>;
    let storedVaultJson: Record<string, unknown> = {};
    let renewalError: Error | undefined;

    if (instance.secretRefId) {
      // A run renews the token first. Without that the test would fail although the runs work.
      // Why it could not be renewed is said below: what is wrong with the stored secret itself comes first.
      renewalError = await this.internal.renewStoredToken(Object.assign(new ConnectorInstance(), instance, { connector })).then(
        () => undefined,
        (err: Error) => err,
      );
      let vaultRaw: string;
      try {
        vaultRaw = await this.rotatedSecrets.newest(instance.secretRefId, await this.secretRefService.resolve(organizationId, instance.secretRefId));
      } catch (err) {
        // The secret is missing (e.g. dev-vault reset). Surface this as a
        // 404 NotFoundException so the caller gets a meaningful error instead of
        // an opaque 500, but let new credentials be tried, as update() lets them be saved.
        // Any other Vault fault is a genuine error and must propagate.
        if (!isSecretMissing(err)) throw err;
        if (Object.keys(credsJsonPatch).length === 0) {
          throw new NotFoundException(`Stored credentials for connector instance ${connectorInstanceId} are missing from Vault — re-configure the connector to restore the secret.`);
        }
        vaultRaw = '{}';
      }
      const vaultJson = JSON.parse(vaultRaw) as Record<string, unknown>;
      storedVaultJson = vaultJson;
      const stored = { ...(instance.metadata ?? {}), ...vaultJson };
      mergedCredsJson = mergeCredsPatch(this.storedCreds(connector, authType, stored).declared, credsJsonPatch);
    } else {
      // NONE-mode vaultless instance (e.g. generic_http/NONE) — no vault to load.
      mergedCredsJson = mergeCredsPatch(this.storedCreds(connector, authType, instance.metadata ?? {}).declared, credsJsonPatch);
    }

    // As update() would save it. For a vendor with a type for each way, the type says which one the runs use.
    const usedMode = 'authMode' in credsJsonPatch ? undefined : authModeOf(vendor, authType);
    mergedCredsJson = withoutUnchosenFields(this.connectorRegistry.tryGetSchema(vendor), mergedCredsJson, credsJsonPatch, usedMode === undefined ? mergedCredsJson : { ...mergedCredsJson, authMode: usedMode });

    this.logger.debug(`testInstance org=${organizationId} vendor=${vendor} instanceId=${connectorInstanceId} patchKeys=[${Object.keys(credsJsonPatch).join(',')}]`);

    // SSRF guard: testInstance bypasses validateCredsShape, but the runner test adapter
    // opens a socket / HTTP request to the merged creds' host/URL — so a caller could
    // probe internal hosts via a crafted credsJsonPatch. Apply the same DNS-resolving
    // host/URL guard the create path runs, BEFORE dispatching to the adapter.
    //
    // CONNREG-1-1: `validateAndRun` now dispatches this same guard itself, so
    // this call is idempotent with that one — it is kept deliberately, not by
    // oversight. It runs BEFORE the shape gate, which is what makes a merged
    // payload that is both SSRF-blocked and shape-incomplete report the blocked
    // host (the precedence the testInstance specs pin) rather than a field
    // error. The registry's dispatch is the backstop for callers that do not
    // pre-guard; this one owns the precedence on the merged-payload path.
    await this.ssrfGuard.enforceSchemaRegisteredUrlSsrfGuard(vendor, mergedCredsJson);

    if (instance.secretRefId) {
      const fields = new Map((this.connectorRegistry.tryGetSchema(vendor)?.fields ?? []).map((f) => [f.key, f]));
      const isSecret = ([key]: [string, unknown]): boolean => isVaultField(fields.get(key));
      const merged = Object.entries(mergedCredsJson);
      const next = { metadata: Object.fromEntries(merged.filter((e) => !isSecret(e))), vault: Object.fromEntries(merged.filter(isSecret)) };
      const stored = { metadata: this.storedCreds(connector, authType, instance.metadata ?? {}).declared, vault: storedVaultJson };
      if (changedAddress(fields, stored.metadata, next.metadata).length > 0) {
        assertSecretsForNewAddress(fields, stored, next, credsJsonPatch, await this.isServiceOwnedSecretRef(organizationId, instance.secretRefId, [SecretMadeForENUM.OAUTH]));
      }
    }

    // With something entered now, the vendor is asked whether that works.
    if (renewalError && Object.keys(credsJsonPatch).length === 0) {
      if (!(renewalError instanceof HttpException)) throw renewalError;
      return { status: CredentialTestStatusENUM.FAILED, durationMs: Date.now() - start, reason: reasonForUser(renewalError, connector.displayName, instance.name) };
    }

    // validateAndRun shape-validates then dispatches to the runner adapter.
    // The merged payload is NEVER logged (every field is a candidate secret).
    return this.connectorRegistry.validateAndRun(vendor, mergedCredsJson, organizationId);
  }

  /**
   * Materializes a transient vendor client from the typed form body and runs a
   * non-mutating probe. No persistence. Returns ok=true on a successful probe;
   * ok=false with a message on probe failure. Throws BadRequestException for
   * shape errors so the modal can highlight the failing field.
   *
   * Phase 1 coverage: S3 live HeadBucket probe; SFTP structural-only (live
   * probe deferred — would require adding ssh2-sftp-client to svc); all other
   * authTypes return ok=false with a "not yet implemented" message.
   *
   * Spec: meta/docs/superpowers/specs/2026-05-16-connectors-settings-redesign.md
   * task 1.2.
   */
  async previewTest(organizationId: string, dto: PreviewConnectorTestDTO): Promise<PreviewConnectorTestResultDTO> {
    void organizationId; // not used today but reserved for org-scoped rate-limiting (spec open Q4)

    const connector = await this.connectorRead.findOne({ where: { connectorId: dto.connectorId } });
    if (!connector) {
      throw new NotFoundException(`Connector ${dto.connectorId} not found`);
    }

    switch (connector.authType) {
      case ConnectorAuthTypeENUM.S3_ACCESS_KEY: {
        if (dto.credsJson !== undefined) {
          await this.credentialValidation.validateCredsShape(connector, connector.authType, dto.credsJson);
        }
        return this.probeS3(dto.credsJson ?? {}, dto.metadata ?? {});
      }
      case ConnectorAuthTypeENUM.SFTP: {
        if (dto.credsJson !== undefined) {
          await this.credentialValidation.validateCredsShape(connector, connector.authType, dto.credsJson);
        }
        // CONNSAVE-SSRF: this arm previously inherited SSRF coverage indirectly from
        // validateCredsShape's save-time guard (removed). Structural-only today, but
        // gate now so a future live SFTP probe lands already covered.
        await this.ssrfGuard.enforceSchemaRegisteredUrlSsrfGuard('sftp', { ...(dto.metadata ?? {}), ...(dto.credsJson ?? {}) });
        return {
          ok: true,
          message: 'SFTP credentials passed structural validation. Live probe not yet implemented in Phase 1.',
        };
      }
      default:
        return {
          ok: false,
          message: `Live preview-test is not yet supported for authType=${connector.authType}. Save the connection and verify via a test flow run.`,
        };
    }
  }

  /**
   * S3 probe: build a transient client from the form body, call HeadBucket
   * against the default bucket. Method is overridable for unit tests (the
   * service tests stub it to avoid hitting AWS).
   *
   * SVC-SEC-002: custom endpoints (Minio / R2) are DNS-resolved and
   * validated via enforceUrlSsrfGuard below, BEFORE the S3Client is
   * constructed — @IsPublicUrl on S3CredentialsDTO cannot do DNS resolution
   * (it only rejects literal private IPs), and the AWS SDK does NOT
   * short-circuit before connecting on bad credentials (it signs the
   * request locally and still opens the TCP connection), so without this
   * guard a public hostname whose A-record resolves to a private/loopback/
   * metadata address would reach a live HeadBucket call from svc.
   */
  protected async probeS3(creds: Record<string, unknown>, metadata: Record<string, unknown>): Promise<PreviewConnectorTestResultDTO> {
    const accessKeyId = pickString(creds, 'accessKeyId');
    const secretAccessKey = pickString(creds, 'secretAccessKey');
    const region = pickString(creds, 'region') ?? pickString(metadata, 'region');
    const bucket = pickString(creds, 'bucket') ?? pickString(metadata, 'bucket');
    const endpoint = pickString(creds, 'endpoint') ?? pickString(metadata, 'endpoint');
    const forcePathStyle = pickBoolean(creds, 'forcePathStyle') ?? pickBoolean(metadata, 'forcePathStyle');

    if (!accessKeyId || !secretAccessKey) {
      return { ok: false, message: 'accessKeyId and secretAccessKey are required for the S3 probe.' };
    }
    if (!region) return { ok: false, message: 'region is required for the S3 probe.' };
    if (!bucket) return { ok: false, message: 'bucket is required for the S3 probe.' };

    if (endpoint) {
      await this.ssrfGuard.enforceUrlSsrfGuard(endpoint, 'endpoint', 'S3');
    }

    const client = new S3Client({
      region,
      credentials: { accessKeyId, secretAccessKey },
      // RES-SVC-10: this probe ran with smithy's defaults — no request timeout
      // and 3 silent retries — so an unreachable bucket held the admin's
      // "test connection" request open indefinitely. maxAttempts is overridden
      // to 1 AFTER the spread: this is an interactive validation probe, where a
      // retry buys nothing and triples the wait the admin sits through.
      ...AWS_CLIENT_BOUNDS,
      maxAttempts: 1,
      ...(endpoint ? { endpoint, forcePathStyle: forcePathStyle ?? true } : {}),
    });

    try {
      await client.send(new HeadBucketCommand({ Bucket: bucket }));
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, message: `HeadBucket failed: ${msg}` };
    } finally {
      client.destroy();
    }
  }

  /**
   * Resolves the effective authType for a create/update call.
   *
   * Multi-auth connectors (allowedAuthTypes.length > 1, e.g. generic_http) require
   * dto.authType, and it must be a member of allowedAuthTypes. Single-auth
   * connectors ignore dto.authType (or accept it iff it equals the singleton)
   * and use connector.authType.
   *
   * Throws BadRequest on multi-auth without dto.authType, or on any authType
   * not in allowedAuthTypes.
   */
  private resolveEffectiveAuthType(connector: Connector, requested: ConnectorAuthTypeENUM | undefined): ConnectorAuthTypeENUM {
    if (connector.allowedAuthTypes.length > 1) {
      if (requested === undefined) {
        throw new BadRequestException({
          message: `authType is required for connector '${connector.vendor}' (allowed: ${connector.allowedAuthTypes.join(', ')}).`,
          code: 'AUTHTYPE_REQUIRED',
        });
      }
      if (!connector.allowedAuthTypes.includes(requested)) {
        throw new BadRequestException({
          message: `authType '${requested}' is not allowed for connector '${connector.vendor}' (allowed: ${connector.allowedAuthTypes.join(', ')}).`,
          code: 'AUTHTYPE_NOT_ALLOWED',
        });
      }
      return requested;
    }
    // Single-auth connector
    if (requested !== undefined && requested !== connector.authType) {
      throw new BadRequestException({
        message: `authType '${requested}' is not allowed for connector '${connector.vendor}' (allowed: ${connector.authType}).`,
        code: 'AUTHTYPE_NOT_ALLOWED',
      });
    }
    return connector.authType;
  }

  /**
   * Settle the authType and `authMode` of a credential write so that they agree
   * with each other and with the credentials.
   *
   * In order of precedence: the `authMode` the caller supplied, the authType the
   * caller supplied, what the merged credentials show, the stored authType. The
   * returned `creds` carry the matching `authMode`. A caller that contradicts
   * itself gets a 400, because either guess would silently keep the wrong
   * credential in use.
   *
   * `defaultYieldsToMode`: the create form always sends the catalog default
   * authType, whatever mode the user picked, so on create that one value does
   * not count as a contradiction.
   *
   * Vendors not listed in AUTH_TYPE_BY_AUTH_MODE only get the allowed-type check.
   */
  private resolveAuthMode(
    connector: Connector,
    input: { explicit?: ConnectorAuthTypeENUM; stored?: ConnectorAuthTypeENUM; supplied: Record<string, unknown>; merged: Record<string, unknown>; defaultYieldsToMode?: boolean },
  ): { authType: ConnectorAuthTypeENUM; creds: Record<string, unknown> } {
    const { explicit, stored, supplied, merged } = input;
    const modes = AUTH_TYPE_BY_AUTH_MODE[connector.vendor];
    if (!modes) return { authType: this.resolveEffectiveAuthType(connector, explicit ?? stored), creds: merged };

    const suppliedMode = supplied.authMode === undefined || isCredsFieldRemoval(supplied.authMode) ? undefined : supplied.authMode;
    const typeOfSuppliedMode = Object.entries(modes).find(([mode]) => mode === suppliedMode)?.[1];
    if (suppliedMode !== undefined && typeOfSuppliedMode === undefined) {
      throw new BadRequestException({
        message: `authMode must be one of ${Object.keys(modes).join(', ')} for connector '${connector.vendor}'.`,
        code: 'AUTHMODE_NOT_ALLOWED',
      });
    }
    const isYieldingDefault = input.defaultYieldsToMode === true && explicit === connector.authType;
    if (explicit !== undefined && typeOfSuppliedMode !== undefined && explicit !== typeOfSuppliedMode && !isYieldingDefault) {
      throw new BadRequestException({
        message: `authType '${explicit}' does not match authMode '${authModeOf(connector.vendor, typeOfSuppliedMode)}' for connector '${connector.vendor}'. Send the pair that belongs together, or only one of them.`,
        code: 'AUTHTYPE_AUTHMODE_MISMATCH',
      });
    }

    const authType = this.resolveEffectiveAuthType(connector, typeOfSuppliedMode ?? explicit ?? this.authTypeShownByCreds(connector.vendor, merged, stored) ?? stored);
    this.assertCredsMatchAuthType(connector, authType, supplied);

    // A removed authMode stays removed, so that validation reports it as required.
    const authMode = authModeOf(connector.vendor, authType);
    const creds = authMode === undefined || isCredsFieldRemoval(supplied.authMode) ? merged : { ...merged, authMode };
    return { authType, creds };
  }

  /** 400 when the caller sends a credential that only another `authMode` uses. */
  private assertCredsMatchAuthType(connector: Connector, authType: ConnectorAuthTypeENUM, supplied: Record<string, unknown>): void {
    const authMode = authModeOf(connector.vendor, authType);
    if (authMode === undefined) return;
    const foreign = this.authModeFields(connector.vendor)
      .filter((f) => !matchesRequiredWhen(authMode, f.equals) && supplied[f.key] !== undefined && !isCredsFieldRemoval(supplied[f.key]))
      .map((f) => f.key);
    if (foreign.length > 0) {
      throw new BadRequestException({
        message: `${foreign.join(', ')} cannot be used with authMode '${authMode}' (authType '${authType}') of connector '${connector.vendor}'. To change the mode, send credsJson with the new authMode and its credentials.`,
        code: 'CREDENTIALS_AUTHMODE_MISMATCH',
      });
    }
  }

  /**
   * Splits stored metadata or a stored vault envelope into the fields of the vendor's
   * credential form and the rest. The rest is what svc wrote for itself, such as the
   * workspace id or the token expiry: it must survive an edit, but the form's shape
   * check would refuse it. Fields of another generic_http mode are in neither part,
   * because they are of no use after a change of mode.
   */
  private storedCreds(connector: Connector, authType: ConnectorAuthTypeENUM, stored: Record<string, unknown>): { declared: Record<string, unknown>; undeclared: Record<string, unknown> } {
    const schema = this.connectorRegistry.tryGetSchema(connector.vendor);
    if (!schema) return { declared: stored, undeclared: {} };
    const fields = new Map(schema.fields.map((f) => [f.key, f]));
    const declared: Record<string, unknown> = {};
    const undeclared: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(stored)) {
      const field = fields.get(key);
      if (!field) undeclared[key] = value;
      else if (connector.vendor !== 'generic_http' || (field.requiredWhen !== undefined && matchesRequiredWhen(authType, field.requiredWhen.equals))) declared[key] = value;
    }
    return { declared, undeclared };
  }

  /** The credential fields that only some `authMode` values of this vendor require. */
  private authModeFields(vendor: string): Array<{ key: string; equals: string | string[] }> {
    const fields = this.connectorRegistry.tryGetSchema(vendor)?.fields ?? [];
    return fields.flatMap((f) => (f.requiredWhen?.fieldKey === 'authMode' ? [{ key: f.key, equals: f.requiredWhen.equals }] : []));
  }

  /**
   * The authType a full set of credentials clearly belongs to, or undefined.
   * A `stored` authType whose credentials are all there works, so it stays, whatever
   * `authMode` says. Otherwise clear means: the `authMode` in it has all its
   * credentials, or there is no `authMode` and exactly one mode has all of them.
   */
  private authTypeShownByCreds(vendor: string, creds: Record<string, unknown>, stored: ConnectorAuthTypeENUM | undefined): ConnectorAuthTypeENUM | undefined {
    const fields = this.authModeFields(vendor);
    const complete = Object.entries(AUTH_TYPE_BY_AUTH_MODE[vendor] ?? {}).filter(([mode]) => {
      const own = fields.filter((f) => matchesRequiredWhen(mode, f.equals));
      return own.length > 0 && own.every((f) => creds[f.key] !== undefined && !isCredsFieldRemoval(creds[f.key]));
    });
    if (complete.some(([, type]) => type === stored)) return stored;
    if (creds.authMode !== undefined) return complete.find(([mode]) => mode === creds.authMode)?.[1];
    return complete.length === 1 ? complete[0][1] : undefined;
  }

  /**
   * The authType this row should have, judged by its stored credentials (as they
   * will be after `dto`). Returns the current one unless the credentials clearly
   * show another. Reads Vault only when the stored `authMode` does not already
   * confirm the authType. A failed read does not fail the save by itself: it is
   * returned as `unreadable`, for a caller that is about to reject something on the
   * strength of an authType that could not be checked.
   */
  private async repairedAuthType(instance: ConnectorInstance, dto: UpdateConnectorInstanceDTO): Promise<{ authType: ConnectorAuthTypeENUM | null; unreadable?: Error }> {
    const current = instance.authType ?? null;
    const secretRefId = dto.secretRefId ?? instance.secretRefId;
    const vendor = Object.keys(AUTH_TYPE_BY_AUTH_MODE).find((v) => current !== null && authModeOf(v, current) !== undefined);
    if (current === null || vendor === undefined || !secretRefId) return { authType: current };
    const metadata = dto.metadata ?? instance.metadata ?? {};
    if (metadata.authMode === authModeOf(vendor, current)) return { authType: current };

    try {
      const vault = JSON.parse(await this.secretRefService.resolve(instance.organizationId, secretRefId)) as Record<string, unknown>;
      return { authType: this.authTypeShownByCreds(vendor, { ...metadata, ...vault }, current) ?? current };
    } catch (err) {
      this.logger.warn(`update: could not read the credentials of instance ${instance.connectorInstanceId} to check its authType: ${(err as Error).message}`);
      // A missing secret is an answer, not a failed read: retrying would not help.
      const missing = isSecretMissing(err);
      return { authType: current, unreadable: missing ? undefined : (err as Error) };
    }
  }

  /**
   * A transaction that stores the credentials of a new or changed connection:
   * `store` inserts their secret and returns its id. `body` may run more than once
   * (SecretRefService.transactionWithNewSecrets). A refusal or an outage of Vault
   * becomes a retryable 503 (svc-910-05): nothing was changed, and a retry writes to
   * a path of its own. A locked vault (409) and a database error keep their own answer.
   */
  private async withStoredCredentials<T>(organizationId: string, instanceName: string, vaultJson: Record<string, unknown>, actorUserId: string, body: (em: EntityManager, store: () => Promise<string>) => Promise<T>): Promise<T> {
    const credentials = { name: instanceSecretRefName(instanceName), kind: SecretKindENUM.GENERIC, value: JSON.stringify(vaultJson), madeFor: SecretMadeForENUM.CONNECTION };
    try {
      return await this.secretRefService.transactionWithNewSecrets(organizationId, { credentials }, actorUserId, (em, secrets) => body(em, async () => (await secrets.create('credentials')).ref.secretRefId));
    } catch (err) {
      if (!(err instanceof InternalServerErrorException || err instanceof VaultUnavailableException)) throw err;
      this.logger.warn(`could not store the credentials of connection "${instanceName}" in organization ${organizationId}: ${err.message}`);
      throw credentialsNotStored();
    }
  }

  /**
   * Refuses to go on using a stored secret with another address (D70), see
   * assertSecretsForNewAddress. Returns what a rotation is to store: without what svc
   * wrote beside the entered fields, such as an access token, when the address changed.
   */
  private async secretsForNewAddress(
    instance: ConnectorInstance,
    previousMetadata: Record<string, unknown>,
    storedVaultJson: Record<string, unknown> | undefined,
    rotatedVaultJson: Record<string, unknown> | undefined,
    supplied: Record<string, unknown>,
    secretRefId: string,
  ): Promise<Record<string, unknown> | undefined> {
    const metadata = instance.metadata ?? {};
    const { vendor } = instance.connector;
    const schema = this.connectorRegistry.tryGetSchema(vendor);
    const fields = schema && new Map(schema.fields.map((f) => [f.key, f]));
    if (changedAddress(fields, previousMetadata, metadata).length === 0) return rotatedVaultJson;

    let vault = storedVaultJson;
    if (vault === undefined) {
      try {
        vault = JSON.parse(await this.readStoredCredentials(instance.organizationId, secretRefId)) as Record<string, unknown>;
      } catch (err) {
        if (!isSecretMissing(err)) throw err;
        vault = {}; // nothing is stored that could be sent anywhere
      }
    }
    const entered = rotatedVaultJson && Object.fromEntries(Object.entries(rotatedVaultJson).filter(([key]) => supplied[key] !== undefined || fields === null || fields.has(key)));
    const madeByOAuth = await this.isServiceOwnedSecretRef(instance.organizationId, secretRefId, [SecretMadeForENUM.OAUTH]);
    const changed = assertSecretsForNewAddress(fields, { metadata: previousMetadata, vault }, { metadata, vault: entered ?? vault }, supplied, madeByOAuth);
    return changed ? entered : rotatedVaultJson;
  }

  /**
   * The stored credentials, for an update that builds on them. A refusal by Vault
   * becomes a retryable 503. That it is missing stays as it is, because the callers
   * treat it as "nothing stored", and so does an answer that a retry cannot change.
   */
  private async readStoredCredentials(organizationId: string, secretRefId: string): Promise<string> {
    try {
      // A renewed token that the vault did not get is in Redis only (svc-1009-06).
      return await this.rotatedSecrets.newest(secretRefId, await this.secretRefService.resolve(organizationId, secretRefId));
    } catch (err) {
      if (isVaultValueMissing(err)) throw err;
      if (err instanceof HttpException && err.getStatus() < 500) throw err;
      this.logger.warn(`update: could not read the stored credentials in ${secretRefId}: ${(err as Error).message}`);
      throw credentialsUnreadable(err as Error);
    }
  }
}

/** Whether a connection has no credentials any more: Vault has no value, or the secret itself is gone or not active (svc-994-01). */
const isSecretMissing = (err: unknown): boolean => err instanceof NotFoundException || isVaultValueMissing(err);

/** The retryable error for a check that needed stored credentials. A locked vault (409) keeps its own answer. */
function credentialsUnreadable(cause: Error): Error {
  if (cause instanceof ConflictException) return cause;
  return new ServiceUnavailableException({
    message: 'The stored credentials of this connection could not be read, so this change could not be checked. Nothing was saved. Try again in a moment.',
    code: 'CREDENTIALS_UNREADABLE',
    retryAfterSeconds: VAULT_UNAVAILABLE_RETRY_AFTER_SECONDS,
  });
}

function credentialsNotStored(): Error {
  return new ServiceUnavailableException({
    message: 'The new credentials of this connection could not be stored. Nothing was saved. Try again in a moment.',
    code: 'CREDENTIALS_NOT_STORED',
    retryAfterSeconds: VAULT_UNAVAILABLE_RETRY_AFTER_SECONDS,
  });
}

/** The `authMode` that is stored under `authType`, for a vendor in AUTH_TYPE_BY_AUTH_MODE. */
function authModeOf(vendor: string, authType: ConnectorAuthTypeENUM): string | undefined {
  return Object.entries(AUTH_TYPE_BY_AUTH_MODE[vendor] ?? {}).find(([, type]) => type === authType)?.[0];
}

function pickString(o: Record<string, unknown>, key: string): string | undefined {
  const v = o[key];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function pickBoolean(o: Record<string, unknown>, key: string): boolean | undefined {
  const v = o[key];
  return typeof v === 'boolean' ? v : undefined;
}

/**
 * JSON.stringify with object keys emitted in sorted order at every depth, so
 * two structurally-equal values serialize identically regardless of the order
 * their keys were inserted. Arrays keep their order — an array is an ordered
 * value, not a bag, and reordering one IS a change.
 */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([l], [r]) => (l < r ? -1 : l > r ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * True iff a metadata-merge produced no change. ConnectorInstance.metadata is a
 * plain JSON object (jsonb column), so a key-by-key compare is sufficient and
 * avoids pulling in a deep-equal dependency. Used by the fast-path PATCH no-op
 * guard. Both sides are treated as {} when null.
 *
 * The per-key compare is key-order-independent at every depth: plain
 * JSON.stringify is insertion-order-dependent, and the callers merge
 * jsonb-canonicalized DB metadata with client-ordered credsJsonPatch values, so
 * two structurally-identical nested objects routinely arrive with different key
 * order. Comparing those raw reported a change that wasn't one, costing a
 * spurious row save and a spurious `connector_instance.updated` event on every
 * routine modal save.
 */
function metadataUnchanged(before: Record<string, unknown> | null | undefined, after: Record<string, unknown>): boolean {
  const a = before ?? {};
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(after);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((k) => Object.prototype.hasOwnProperty.call(after, k) && stableStringify(a[k]) === stableStringify(after[k]));
}
