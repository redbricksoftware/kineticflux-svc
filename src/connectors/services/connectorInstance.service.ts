import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { resolveSrv } from 'node:dns/promises';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import {
  AdpMTLSOAuth2CredentialsDTO,
  ApiKeyCredentialsDTO,
  AwsSnsCredentialsDTO,
  AzureBlobCredentialsDTO,
  Connector,
  ConnectorEnvironmentENUM,
  ConnectorInstance,
  ConnectorInstanceUsage,
  ConnectorAuthTypeENUM,
  ConnectorInstanceUsageDTO,
  ConnectorInstanceUsageFlowDTO,
  CreateConnectorInstanceDTO,
  CredentialSchemaDTO,
  CredentialTestResponseDTO,
  discriminatorFieldKeys,
  DiscordWebhookCredentialsDTO,
  GenericHttpApiKeyCredentialsDTO,
  GenericHttpBasicCredentialsDTO,
  GenericHttpBearerCredentialsDTO,
  GenericHttpNoneCredentialsDTO,
  GenericHttpOAuth2ClientCredentialsCredentialsDTO,
  GoogleOAuth2CredentialsInputDTO,
  GoogleServiceAccountCredentialsDTO,
  MicrosoftOAuth2CredentialsDTO,
  PreviewConnectorTestDTO,
  PreviewConnectorTestResultDTO,
  S3CredentialsDTO,
  SalesforceUserpassCredentialsDTO,
  SendgridCredentialsDTO,
  SftpCredentialsDTO,
  SlackBotTokenCredentialsDTO,
  TwilioCredentialsDTO,
  UpdateConnectorInstanceDTO,
  ZendeskApiTokenCredentialsDTO,
  ZendeskOAuth2CredentialsDTO,
  GitHubPatCredentialsDTO,
  GitHubAppCredentialsDTO,
  SnowflakeKeypairCredentialsDTO,
  SnowflakePasswordCredentialsDTO,
  DatabricksPatCredentialsDTO,
  AwsAccessKeyCredentialsDTO,
  KafkaSaslCredentialsDTO,
  AirtablePatCredentialsDTO,
  AirtableOAuth2CredentialsDTO,
  NotionInternalCredentialsDTO,
  NotionOAuth2CredentialsDTO,
  IntercomAccessTokenCredentialsDTO,
  IntercomOAuth2CredentialsDTO,
  splitCredsByClassification,
} from '@kineticflux/shared-dto';
import { ShopifyAccessTokenCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/shopify-access-token-credentials.dto';
import { ShopifyOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/shopify-oauth2-credentials.dto';
import { JiraApiTokenCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/jira-api-token-credentials.dto';
import { JiraOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/jira-oauth2-credentials.dto';
import { LinearApiKeyCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/linear-api-key-credentials.dto';
import { LinearOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/linear-oauth2-credentials.dto';
import { RedisConnectionCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/redis-connection-credentials.dto';
import { PostgresCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/postgres-credentials.dto';
import { MysqlCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/mysql-credentials.dto';
import { MssqlCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/mssql-credentials.dto';
import { RabbitMqUserpassCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/rabbitmq-userpass-credentials.dto';
import { OllamaCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/ollama-credentials.dto';
import { XeroOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/xero-oauth2-credentials.dto';
import { QuickbooksOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/quickbooks-oauth2-credentials.dto';
import { LinkedinOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/linkedin-oauth2-credentials.dto';
import { ZoomOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/zoom-oauth2-credentials.dto';
import { MarketoOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/marketo-oauth2-credentials.dto';
import { PaypalOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/paypal-oauth2-credentials.dto';
import { RingcentralOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/ringcentral-oauth2-credentials.dto';
import { PinterestOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/pinterest-oauth2-credentials.dto';
import { SfmcOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/sfmc-oauth2-credentials.dto';
import { PaylocityOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/paylocity-oauth2-credentials.dto';
import { CventOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/cvent-oauth2-credentials.dto';
import { CoupaOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/coupa-oauth2-credentials.dto';
import { AzureCosmosKeyCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/azure-cosmos-key-credentials.dto';
import { MongoDbConnectionStringCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/mongodb-connection-string-credentials.dto';
import { WoocommerceApiKeyCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/woocommerce-api-key-credentials.dto';
import { SugarcrmOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/sugarcrm-oauth2-credentials.dto';
import { LdapBindCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/ldap-bind-credentials.dto';
import { OneloginOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/onelogin-oauth2-credentials.dto';
import { assertPublicUrlAsync } from '@kineticflux/shared-dto/network';
import { MarketoTokenService } from './marketoToken.service.js';
import { PaypalTokenService } from './paypalToken.service.js';
import { SfmcTokenService } from './sfmcToken.service.js';
import { PaylocityTokenService } from './paylocityToken.service.js';
import { CventTokenService } from './cventToken.service.js';
import { CoupaTokenService } from './coupaToken.service.js';
import { HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { DataSource, In, Repository } from 'typeorm';
import { ConnectorStatusENUM } from '@kineticflux/shared-dto';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { StringUtil } from '../../utils/string.util.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { ConnectorRegistryService } from './connectorRegistry.service.js';
import { GoogleOauthService } from './googleOauth.service.js';
import { isVaultField } from '../utils/vaultField.util.js';

// authType → credential DTO that carries field-FORMAT decorators (@Matches / @IsPublicUrl).
// The schema-registered validation path enforces presence/type via validateCredsViaSchema but
// otherwise bypasses these DTOs; this map lets it re-apply the authoritative FORMAT rules
// (single source of truth — same DTOs the switch-case path uses) without duplicating regexes.
// NOTE: the legacy switch-case in validateCredsShape and getCredsDTOClass still hard-code
// the same authType→DTO pairs; unifying them onto a single registry consumed by all three
// call sites is a tracked follow-up (svc-13-F3) — keep the three in sync for now.
const CREDS_FORMAT_DTO_BY_AUTH_TYPE: Partial<Record<ConnectorAuthTypeENUM, new () => object>> = {
  [ConnectorAuthTypeENUM.SFTP]: SftpCredentialsDTO,
  [ConnectorAuthTypeENUM.S3_ACCESS_KEY]: S3CredentialsDTO,
  [ConnectorAuthTypeENUM.BOT_TOKEN]: SlackBotTokenCredentialsDTO,
  [ConnectorAuthTypeENUM.MTLS_OAUTH2]: AdpMTLSOAuth2CredentialsDTO,
  [ConnectorAuthTypeENUM.API_KEY]: GenericHttpApiKeyCredentialsDTO,
  [ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS]: GenericHttpOAuth2ClientCredentialsCredentialsDTO,
  [ConnectorAuthTypeENUM.SALESFORCE_USERPASS]: SalesforceUserpassCredentialsDTO,
  [ConnectorAuthTypeENUM.ZENDESK_API_TOKEN]: ZendeskApiTokenCredentialsDTO,
  [ConnectorAuthTypeENUM.ZENDESK_OAUTH2]: ZendeskOAuth2CredentialsDTO,
  [ConnectorAuthTypeENUM.GITHUB_APP]: GitHubAppCredentialsDTO,
  [ConnectorAuthTypeENUM.MICROSOFT_OAUTH2]: MicrosoftOAuth2CredentialsDTO,
  [ConnectorAuthTypeENUM.AWS_ACCESS_KEY]: AwsAccessKeyCredentialsDTO,
  [ConnectorAuthTypeENUM.AWS_SNS]: AwsSnsCredentialsDTO,
  [ConnectorAuthTypeENUM.NOTION_INTERNAL]: NotionInternalCredentialsDTO,
  [ConnectorAuthTypeENUM.SHOPIFY_ACCESS_TOKEN]: ShopifyAccessTokenCredentialsDTO,
  [ConnectorAuthTypeENUM.JIRA_API_TOKEN]: JiraApiTokenCredentialsDTO,
  [ConnectorAuthTypeENUM.XERO_OAUTH2]: XeroOAuth2CredentialsDTO,
  [ConnectorAuthTypeENUM.QUICKBOOKS_OAUTH2]: QuickbooksOAuth2CredentialsDTO,
  [ConnectorAuthTypeENUM.LINKEDIN_OAUTH2]: LinkedinOAuth2CredentialsDTO,
  [ConnectorAuthTypeENUM.MARKETO_OAUTH2]: MarketoOAuth2CredentialsDTO,
  [ConnectorAuthTypeENUM.LINEAR_API_KEY]: LinearApiKeyCredentialsDTO,
  [ConnectorAuthTypeENUM.OLLAMA_CONNECTION]: OllamaCredentialsDTO,
  [ConnectorAuthTypeENUM.SFMC_OAUTH2]: SfmcOAuth2CredentialsDTO,
  [ConnectorAuthTypeENUM.PAYLOCITY_OAUTH2]: PaylocityOAuth2CredentialsDTO,
  [ConnectorAuthTypeENUM.AZURE_COSMOS_KEY]: AzureCosmosKeyCredentialsDTO,
  [ConnectorAuthTypeENUM.COUPA_OAUTH2]: CoupaOAuth2CredentialsDTO,
  [ConnectorAuthTypeENUM.TWILIO]: TwilioCredentialsDTO,
  [ConnectorAuthTypeENUM.DISCORD_WEBHOOK]: DiscordWebhookCredentialsDTO,
  [ConnectorAuthTypeENUM.SENDGRID_API_KEY]: SendgridCredentialsDTO,
  [ConnectorAuthTypeENUM.SUGARCRM_OAUTH2]: SugarcrmOAuth2CredentialsDTO,
  // LDAP: url field uses @IsUrl with ldap/ldaps protocol restriction
  [ConnectorAuthTypeENUM.LDAP_BIND]: LdapBindCredentialsDTO,
  // OneLogin: subdomain field uses @Matches regex (SSRF guard at DTO layer)
  [ConnectorAuthTypeENUM.ONELOGIN_OAUTH2]: OneloginOAuth2CredentialsDTO,
};

// Wall-clock bound for the best-effort provider-side OAuth token revocation on
// instance delete. Revocation is fire-and-forget — a hung provider must NOT
// block the delete (PATTERN-ABORT). 5s is generous for a single POST/DELETE.
const OAUTH_REVOKE_TIMEOUT_MS = 5_000;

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
    private readonly googleOauth: GoogleOauthService,
    private readonly connectorRegistry: ConnectorRegistryService,
    private readonly marketoToken: MarketoTokenService,
    private readonly paypalToken: PaypalTokenService,
    private readonly sfmcToken: SfmcTokenService,
    private readonly paylocityToken: PaylocityTokenService,
    private readonly cventToken: CventTokenService,
    private readonly coupaToken: CoupaTokenService,
    // Last positional so test harnesses that constructed the service with the
    // pre-fix 10-arg signature still work when supplied with an 11th DataSource
    // mock; mocking out the DataSource is required because update() now wraps
    // the SecretRef rotation in dataSource.transaction (the fix for the
    // UQ_secret_refs_org_name collision on the second credsJson save).
    @InjectDataSource()
    private readonly dataSource: DataSource,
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

  async create(organizationId: string, dto: CreateConnectorInstanceDTO, actorUserId: string): Promise<ConnectorInstance> {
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
    const effectiveAuthType = this.resolveEffectiveAuthType(connector, dto.authType);

    // Validate credentials shape when credsJson is provided
    if (dto.credsJson !== undefined) {
      await this.validateCredsShape(connector, effectiveAuthType, dto.credsJson);
    }

    // Google JSON-paste fallback: the user supplied (clientId, clientSecret,
    // refreshToken) only. Exchange against Google's token endpoint to capture
    // accessToken + grantedScopes BEFORE we persist. The popup OAuth path
    // persists directly through GoogleOauthService.completeCallback and never
    // reaches this method, so this hook only fires for the BYO path.
    if (dto.credsJson !== undefined && effectiveAuthType === ConnectorAuthTypeENUM.GOOGLE_OAUTH2) {
      dto = { ...dto, credsJson: await this.expandGoogleOAuth2InputToEnvelope(dto.credsJson) };
    }

    // Persist credsJson to Vault and derive metadata split.
    // generic_http with authType=NONE is a special case: no Vault SecretRef is created
    // (the instance carries no sensitive credential — secretRefId=null persists).
    let resolvedSecretRefId: string | null = dto.secretRefId ?? null;
    let resolvedMetadata: Record<string, unknown> | null = dto.metadata ?? null;

    const isNoneVaultlessMode = (connector.vendor === 'generic_http' && effectiveAuthType === ConnectorAuthTypeENUM.NONE) || effectiveAuthType === ConnectorAuthTypeENUM.OLLAMA_CONNECTION;

    if (dto.credsJson !== undefined && !isNoneVaultlessMode) {
      const { vaultJson, metadata } = this.splitCredsJson(connector, effectiveAuthType, dto.credsJson);
      const secretRef = await this.secretRefService.create(
        organizationId,
        {
          name: `connector-instance:${dto.name}`,
          kind: SecretKindENUM.GENERIC,
          value: JSON.stringify(vaultJson),
        },
        actorUserId,
      );
      resolvedSecretRefId = secretRef.secretRefId;
      // Merge caller-supplied metadata with the derived non-sensitive fields
      resolvedMetadata = { ...metadata, ...(resolvedMetadata ?? {}) };
    } else if (isNoneVaultlessMode && dto.credsJson !== undefined) {
      // NONE mode: validate the (empty) DTO shape but skip Vault write. Any
      // derived metadata from the split would be empty too; honour caller metadata as-is.
      const { metadata } = this.splitCredsJson(connector, effectiveAuthType, dto.credsJson);
      resolvedMetadata = { ...metadata, ...(resolvedMetadata ?? {}) };
    }

    // Only multi-auth connectors persist instance.authType — single-auth instances
    // leave the column NULL and the resolver falls back to connector.authType.
    const persistedAuthType: ConnectorAuthTypeENUM | null = connector.allowedAuthTypes.length > 1 ? effectiveAuthType : null;

    const instance = await this.instanceWrite.save(
      this.instanceWrite.create({
        organizationId,
        connectorId: dto.connectorId,
        name: dto.name,
        secretRefId: resolvedSecretRefId,
        authType: persistedAuthType,
        metadata: resolvedMetadata,
        enabled: true,
        lastUsedAt: null,
        // environment defaults to PRODUCTION when omitted. lastTestStatus and
        // lastTestedAt are server-managed (not accepted on create DTOs) — a
        // freshly-created instance is always untested, so both start null.
        environment: dto.environment ?? ConnectorEnvironmentENUM.PRODUCTION,
        lastTestStatus: null,
        lastTestedAt: null,
      }),
    );

    this.events.emit('connector_instance.created', {
      connectorInstanceId: instance.connectorInstanceId,
      organizationId,
      connectorId: dto.connectorId,
      name: instance.name,
      actorUserId,
    });

    return instance;
  }

  async update(organizationId: string, connectorInstanceId: string, dto: UpdateConnectorInstanceDTO, actorUserId: string): Promise<ConnectorInstance> {
    const instance = await this.instanceWrite.findOne({ where: { connectorInstanceId, organizationId } });
    if (!instance) throw new NotFoundException(`ConnectorInstance ${connectorInstanceId} not found`);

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

    // Capture old secretRefId before potentially overwriting it
    const oldSecretRefId: string | null = instance.secretRefId ?? null;

    // Reject ambiguous: caller must provide one or neither, not both
    if (dto.credsJson !== undefined && dto.credsJsonPatch !== undefined) {
      throw new BadRequestException('Provide credsJson OR credsJsonPatch, not both');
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

      const effectiveAuthType = this.resolveEffectiveAuthType(connector, instance.authType ?? undefined);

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
      const patchTouchesSecretsOrDiscriminator = fieldByKey === null ? true : Object.keys(dto.credsJsonPatch).some((k) => isVaultField(fieldByKey.get(k)) || (discriminators?.has(k) ?? false));

      if (isNoneVaultlessMode) {
        // generic_http NONE / OLLAMA_CONNECTION: no Vault envelope. Apply patch
        // directly to metadata. Run the SSRF dispatcher here explicitly because
        // validateMetadataPatch (where the dispatcher normally runs) is bypassed
        // on this path. The ollama case guards baseUrl; generic_http NONE has no
        // URL field, so its case is a no-op.
        this.logger.log('credsJsonPatch: vaultless NONE-mode metadata merge', {
          connectorInstanceId,
          organizationId,
          patchKeys: Object.keys(dto.credsJsonPatch),
        });
        const mergedMetadata = { ...(instance.metadata ?? {}), ...dto.credsJsonPatch };
        // SSRF guard must run on the merged state (not just the patch) so a
        // repoint that restores a private URL from a previously-safe value is
        // still caught. Runs before the metadataUnchanged check so validation
        // always fires even if the value wasn't changed by this patch.
        await this.enforceSchemaRegisteredUrlSsrfGuard(connector.vendor, mergedMetadata);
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
          patchKeys: Object.keys(dto.credsJsonPatch),
        });
        await this.validateMetadataPatch(connector, effectiveAuthType, schema, dto.credsJsonPatch);
        const mergedMetadata = { ...(instance.metadata ?? {}), ...dto.credsJsonPatch };
        metadataPatchIsNoOp = metadataUnchanged(instance.metadata, mergedMetadata);
        instance.metadata = mergedMetadata;
      } else {
        // Rotate path: at least one patch key is a vault field, a
        // discriminator referenced by `requiredWhen`, or the vendor has no
        // schema. Load existing credsJson from Vault + metadata, apply
        // patch, validate (the merged shape runs through the full DTO
        // validators, which catch e.g. an SFTP authMode flip that leaves
        // the row missing its new mode's required field), rotate.
        const patchKeys = Object.keys(dto.credsJsonPatch);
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
        const existingVaultJsonRaw = await this.secretRefService.resolve(organizationId, instance.secretRefId!);
        const existingVaultJson = JSON.parse(existingVaultJsonRaw) as Record<string, unknown>;

        // Reconstruct full credsJson: metadata fields first, vault fields override
        // (vault is authoritative for fields that appear in both halves, e.g. SFTP host).
        const currentCredsJson: Record<string, unknown> = {
          ...(instance.metadata ?? {}),
          ...existingVaultJson,
        };

        // Apply patch on top.
        const mergedCredsJson: Record<string, unknown> = { ...currentCredsJson, ...dto.credsJsonPatch };

        // Validate the merged shape — patch could produce an invalid combination.
        await this.validateCredsShape(connector, effectiveAuthType, mergedCredsJson);

        // Rotate: split → stash vault payload for the txn → update in-memory
        // metadata. The actual SecretRef create + instance save run in the
        // txn block below so old.isActive=false and new INSERT land atomically
        // (the partial unique index would otherwise reject the new INSERT).
        const { vaultJson, metadata } = this.splitCredsJson(connector, effectiveAuthType, mergedCredsJson);
        pendingRotation = { vaultJson };
        instance.metadata = { ...metadata };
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
      const effectiveAuthType = this.resolveEffectiveAuthType(connector, dto.authType ?? instance.authType ?? undefined);

      // "Leave blank to keep existing" (partial multi-secret update): a caller may
      // send a full credsJson that OMITS unchanged secret fields it cannot see —
      // e.g. the web modal replaces the mTLS cert+key but leaves Client Secret blank,
      // because secret values are never sent to the browser. Overlay dto.credsJson on
      // the existing decrypted envelope so omitted fields keep their current value.
      // This mirrors testInstance(), which merges before probing — that inconsistency
      // is exactly why "Test connection" passed but Save 400'd on the required
      // clientSecret. Google is exempt: its credsJson path is a fresh 3-field paste
      // that gets expanded wholesale (merging a prior envelope would corrupt it).
      let effectiveCredsJson: Record<string, unknown> = dto.credsJson;
      if (instance.secretRefId && effectiveAuthType !== ConnectorAuthTypeENUM.GOOGLE_OAUTH2) {
        const existingEnvelopeRaw = await this.secretRefService.resolve(organizationId, instance.secretRefId);
        const existingEnvelope = JSON.parse(existingEnvelopeRaw) as Record<string, unknown>;
        effectiveCredsJson = { ...(instance.metadata ?? {}), ...existingEnvelope, ...dto.credsJson };
      }

      await this.validateCredsShape(connector, effectiveAuthType, effectiveCredsJson);

      // Same Google expansion hook as create(). On update, the user pasted a
      // fresh 3-field input; we exchange it for the full envelope before split.
      // Bound to a local because reassigning dto loses the !== undefined
      // narrowing TypeScript inferred at the if-statement.
      const credsJsonForSplit: Record<string, unknown> = effectiveAuthType === ConnectorAuthTypeENUM.GOOGLE_OAUTH2 ? await this.expandGoogleOAuth2InputToEnvelope(dto.credsJson) : effectiveCredsJson;

      const isNoneVaultlessMode = (connector.vendor === 'generic_http' && effectiveAuthType === ConnectorAuthTypeENUM.NONE) || effectiveAuthType === ConnectorAuthTypeENUM.OLLAMA_CONNECTION;

      if (isNoneVaultlessMode) {
        // Switching to NONE mode (or persisting a NONE update): no Vault write.
        // The old SecretRef is left for the soft-delete pass below.
        const { metadata } = this.splitCredsJson(connector, effectiveAuthType, credsJsonForSplit);
        instance.secretRefId = null;
        if (dto.metadata === undefined) {
          instance.metadata = { ...metadata, ...(instance.metadata ?? {}) };
        }
      } else {
        const { vaultJson, metadata } = this.splitCredsJson(connector, effectiveAuthType, credsJsonForSplit);

        // Stash for the rotation txn below. secretRefService.create + the
        // instance save + markInactive of the old ref all run atomically so
        // the partial unique index UQ_secret_refs_org_name doesn't reject the
        // new SecretRef INSERT on a second consecutive save.
        pendingRotation = { vaultJson };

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
          instance.metadata = { ...(instance.metadata ?? {}), ...metadata };
        }
      }

      // Persist the new authType only on multi-auth connectors.
      if (connector.allowedAuthTypes.length > 1) {
        instance.authType = effectiveAuthType;
      }
    }

    if (dto.secretRefId !== undefined) instance.secretRefId = dto.secretRefId;
    if (dto.enabled !== undefined) instance.enabled = dto.enabled;
    if (dto.metadata !== undefined) instance.metadata = dto.metadata;

    // Task 14 — env + lastTest fields. These are label/audit columns, no rotation
    // semantics. Caller passes them explicitly; omit = keep existing.
    if (dto.environment !== undefined) instance.environment = dto.environment;
    if (dto.lastTestStatus !== undefined) {
      instance.lastTestStatus = dto.lastTestStatus ?? null;
    }
    if (dto.lastTestedAt !== undefined) {
      instance.lastTestedAt = dto.lastTestedAt ? new Date(dto.lastTestedAt) : null;
    }

    // No-op short-circuit: a metadata-only fast-path PATCH whose merged metadata
    // equals what's already stored AND which mutates nothing else. Skip the row
    // save and the `connector_instance.updated` emit entirely — there is no state
    // change to persist or notify on. Guarded conservatively: only fires when the
    // request carried a credsJsonPatch that no-op'd and NO other field
    // (rename / enabled / metadata override / env / lastTest* / secretRefId /
    // credsJson rotation) touched the row.
    const onlyCredsJsonPatchProvided =
      dto.name === undefined && dto.secretRefId === undefined && dto.enabled === undefined && dto.metadata === undefined && dto.environment === undefined && dto.lastTestStatus === undefined && dto.lastTestedAt === undefined && dto.credsJson === undefined;
    if (metadataPatchIsNoOp && pendingRotation === null && onlyCredsJsonPatchProvided) {
      this.logger.log('credsJsonPatch: no-op metadata patch — skipping save + event', { connectorInstanceId, organizationId });
      return instance;
    }

    // Persist. Two paths:
    //
    //   - Rotation path (`pendingRotation` set by the credsJson / credsJsonPatch
    //     rotate arms above): wrap markInactive(old) + secretRefService.create(new)
    //     + instance save in a single dataSource.transaction. The old ref must
    //     flip to isActive=false in the SAME txn the new ref is inserted,
    //     otherwise the partial unique index UQ_secret_refs_org_name rejects
    //     the new INSERT (the second consecutive credsJson save bug).
    //
    //   - Non-rotation path (any other update — enabled, environment,
    //     lastTestStatus, rename, fast-path credsJsonPatch that only mutates
    //     metadata, etc.): simple instanceWrite.save as today.
    //
    // SecretRef.create's vault write happens INSIDE the txn callback today
    // (createPhase1 writes plaintext, createPhase2 writes ciphertext, both
    // before the em.save). That's fine — vault is external and the failure
    // mode (vault unreachable) cancels the txn cleanly because we never reach
    // the em.save call. The compensating vault delete on insert failure stays
    // wired up inside createPhase1.
    let saved: ConnectorInstance;
    if (pendingRotation) {
      const rotationVaultJson = pendingRotation.vaultJson;
      try {
        saved = await this.dataSource.transaction(async (em) => {
          // 1. Flip the old SecretRef inactive inside the txn (idempotent if
          //    oldSecretRefId is null — we skip the call entirely). This frees
          //    up the (orgId, name) slot under the partial unique index.
          if (oldSecretRefId !== null) {
            await this.secretRefService.markInactive(em, organizationId, oldSecretRefId, actorUserId);
          }

          // 2. Insert the new SecretRef (vault write + row insert + audit).
          //    The em is threaded through so the row insert and audit log
          //    join this txn.
          const newSecretRef = await this.secretRefService.create(
            organizationId,
            {
              name: `connector-instance:${instance.name}`,
              kind: SecretKindENUM.GENERIC,
              value: JSON.stringify(rotationVaultJson),
            },
            actorUserId,
            undefined,
            em,
          );

          // 3. Repoint the in-memory instance at the new secret and save.
          instance.secretRefId = newSecretRef.secretRefId;
          return em.save(ConnectorInstance, instance);
        });
      } catch (err) {
        // Txn rolled back — both the old ref's isActive flip and the new ref's
        // row insert are gone. The vault write inside secretRefService.create
        // already self-compensates on insert failure; if the failure happened
        // AFTER the new row was inserted (e.g., the ConnectorInstance.save
        // failed), the vault entry for the new ref is now an orphan. Best-
        // effort delete-by-name lookup is awkward (we don't have the new
        // secretRefId outside the txn), and the row never landed so the only
        // observable effect is a stale vault entry — log and rethrow.
        this.logger.error(`ConnectorInstanceService.update: rotation txn failed; old SecretRef ${oldSecretRefId} remains active. New vault entry (if any) may be orphaned. Error: ${(err as Error).message}`, {
          connectorInstanceId,
          organizationId,
          oldSecretRefId,
        });
        throw err;
      }

      // Post-commit: best-effort vault cleanup of the OLD ref. softDelete is
      // idempotent on an already-inactive row — it sees isActive=false (we
      // flipped it in the txn), checks bindings, and either no-ops the save
      // (bindings exist) or hard-removes the row + vault.delete (no bindings).
      // Failure here is logged and swallowed — the new ref is already live;
      // the old vault entry becomes an orphan for background cleanup, not a
      // blocker.
      if (oldSecretRefId !== null && oldSecretRefId !== saved.secretRefId) {
        try {
          await this.secretRefService.softDelete(organizationId, oldSecretRefId, actorUserId);
        } catch (err) {
          this.logger.warn(`ConnectorInstanceService.update: vault cleanup of old SecretRef ${oldSecretRefId} failed — orphaned. Error: ${(err as Error).message}`, { connectorInstanceId, organizationId, oldSecretRefId });
        }
      }
    } else {
      // Non-rotation path. Includes the credsJson NONE-mode arm (which set
      // instance.secretRefId = null and produced no pendingRotation): if the
      // old ref existed, soft-delete it after the save as today.
      saved = await this.instanceWrite.save(instance);

      const noneModeRotation = dto.credsJson !== undefined && oldSecretRefId !== null && oldSecretRefId !== saved.secretRefId;
      if (noneModeRotation) {
        try {
          await this.secretRefService.softDelete(organizationId, oldSecretRefId, actorUserId);
        } catch (err) {
          this.logger.warn(`ConnectorInstanceService.update: soft-delete of old SecretRef ${oldSecretRefId} failed — orphaned. Error: ${(err as Error).message}`, { connectorInstanceId, organizationId, oldSecretRefId });
        }
      }
    }

    this.events.emit('connector_instance.updated', {
      connectorInstanceId: saved.connectorInstanceId,
      organizationId,
      actorUserId,
    });

    return saved;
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
    // Resolve the set of instance IDs we're reporting on. The id filter is
    // pushed into SQL via `In(...)` (org predicate preserved — PATTERN-ORGSCOPE)
    // rather than loading every org instance and filtering in memory.
    const hasIdFilter = connectorInstanceIds !== undefined && connectorInstanceIds.length > 0;
    const instances = await this.instanceRead.find({
      where: hasIdFilter ? { organizationId, connectorInstanceId: In(connectorInstanceIds) } : { organizationId },
    });

    if (instances.length === 0) return [];

    const instanceIdSet = instances.map((i) => i.connectorInstanceId);

    // Junction lookup keyed on (organizationId, connectorInstanceId). The
    // flowVersionId filter prunes orphan-version rows whose flow no longer
    // points at them (e.g., a flow that has been re-saved many times keeps
    // junction rows for every historical draft version, but listUsage only
    // surfaces those still referenced by publishedVersionId or draftVersionId).
    const sql = `
      SELECT
        u."connectorInstanceId",
        u."flowId",
        f."name" AS "flowName",
        u."vertexName"
      FROM connector_instance_usages u
      JOIN flows f ON f."flowId" = u."flowId" AND f."organizationId" = u."organizationId"
      WHERE u."organizationId" = $1
        AND u."connectorInstanceId" = ANY($2::uuid[])
        AND u."flowVersionId" IN (f."publishedVersionId", f."draftVersionId")
    `;

    const rawRows = await this.usageRead.manager.query<Array<{ connectorInstanceId: string; flowId: string; flowName: string; vertexName: string }>>(sql, [organizationId, instanceIdSet]);

    // Group rows by (connectorInstanceId, flowId) in JS — deduplicates publish+draft matches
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
    const instance = await this.instanceWrite.findOne({ where: { connectorInstanceId, organizationId } });
    if (!instance) throw new NotFoundException(`ConnectorInstance ${connectorInstanceId} not found`);

    // Task 1.4: Reject deletion when the instance is still referenced by flows.
    // bypassUsageCheck=true is set by the controller after the graph-based dependency guard
    // has already cleared the check (force-delete path with ORG_DEPENDENCY_GRAPH_ADMIN).
    if (!bypassUsageCheck) {
      const [usage] = await this.listUsage(organizationId, [connectorInstanceId]);
      if (usage && usage.flowCount > 0) {
        throw new ConflictException({
          code: 'CONNECTOR_INSTANCE_IN_USE',
          message: `Connector instance is still referenced by ${usage.flowCount} flow(s); disable it or remove the references first.`,
          flows: usage.flows,
        });
      }
    }

    // SECURITY (S10): Revoke OAuth tokens at the provider before removing the
    // row. Best-effort — a revocation failure is logged but MUST NOT block the
    // delete. The row removal and event emission below always run.
    await this.revokeOAuthTokenIfApplicable(instance, organizationId);

    await this.instanceWrite.remove(instance);

    this.events.emit('connector_instance.deleted', {
      connectorInstanceId,
      organizationId,
      actorUserId,
    });
  }

  /**
   * Attempt to revoke OAuth tokens at the provider for connectors that use
   * OAuth2. Called just before the ConnectorInstance row is removed.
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

    const effectiveAuthType = instance.authType ?? connector.authType;

    // Determine whether this authType warrants revocation.
    const isOAuthRevocable = effectiveAuthType === ConnectorAuthTypeENUM.GOOGLE_OAUTH2 || effectiveAuthType === ConnectorAuthTypeENUM.BOT_TOKEN || effectiveAuthType === ConnectorAuthTypeENUM.AIRTABLE_OAUTH2;

    if (!isOAuthRevocable) return;

    // Resolve the Vault secret to extract the token to revoke.
    if (!instance.secretRefId) return;

    let vaultJson: Record<string, unknown>;
    try {
      const raw = await this.secretRefService.resolve(organizationId, instance.secretRefId);
      vaultJson = JSON.parse(raw) as Record<string, unknown>;
    } catch (err) {
      this.logger.warn(`OAuth revocation skipped for ConnectorInstance ${instance.connectorInstanceId}: could not resolve vault secret — ${(err as Error).message}`);
      return;
    }

    try {
      switch (effectiveAuthType) {
        case ConnectorAuthTypeENUM.GOOGLE_OAUTH2: {
          // Google: revoke the refresh token (or access token as fallback).
          // POST https://oauth2.googleapis.com/revoke?token=<token>
          // Revoking the refresh token invalidates all derived access tokens.
          const token = (typeof vaultJson['refreshToken'] === 'string' ? vaultJson['refreshToken'] : vaultJson['accessToken']) as string | undefined;
          if (!token) {
            this.logger.warn(`OAuth revocation skipped for Google ConnectorInstance ${instance.connectorInstanceId}: no token in vault`);
            return;
          }
          const googleResp = await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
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

        case ConnectorAuthTypeENUM.BOT_TOKEN: {
          // Slack: revoke the bot token via the auth.revoke API method.
          // POST https://slack.com/api/auth.revoke
          // Authorization: Bearer <token>
          const botToken = vaultJson['botToken'] as string | undefined;
          if (!botToken) {
            this.logger.warn(`OAuth revocation skipped for Slack ConnectorInstance ${instance.connectorInstanceId}: no botToken in vault`);
            return;
          }
          const slackResp = await fetch('https://slack.com/api/auth.revoke', {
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

        case ConnectorAuthTypeENUM.AIRTABLE_OAUTH2: {
          // Airtable: revoke the access token.
          // DELETE https://airtable.com/oauth2/v1/token/revoke
          // with the access token in the Authorization header as a Bearer.
          const accessToken = vaultJson['accessToken'] as string | undefined;
          if (!accessToken) {
            this.logger.warn(`OAuth revocation skipped for Airtable ConnectorInstance ${instance.connectorInstanceId}: no accessToken in vault`);
            return;
          }
          const airtableResp = await fetch('https://airtable.com/oauth2/v1/token/revoke', {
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
   *   4. Merge: { metadata, ...vault, ...credsJsonPatch } — patch wins.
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
    const instance = await this.instanceRead.findOne({
      where: { connectorInstanceId, organizationId },
    });
    if (!instance) throw new NotFoundException(`ConnectorInstance ${connectorInstanceId} not found`);

    const connector = await this.connectorRead.findOne({ where: { connectorId: instance.connectorId } });
    if (!connector) throw new NotFoundException(`Connector ${instance.connectorId} not found`);

    // Validate the instance's authType combination (throws on a disallowed
    // pairing); the resolved value itself isn't needed on the test path.
    this.resolveEffectiveAuthType(connector, instance.authType ?? undefined);
    const vendor = connector.vendor;

    // Build merged credsJson: stored metadata + vault (when present) + caller patch.
    // Vault is authoritative for any key that appears in both metadata and vault
    // (same merge order as the rotate arm in update()). The caller patch wins
    // over both so user-typed overrides take effect.
    let mergedCredsJson: Record<string, unknown>;

    if (instance.secretRefId) {
      const vaultRaw = await this.secretRefService.resolve(organizationId, instance.secretRefId);
      const vaultJson = JSON.parse(vaultRaw) as Record<string, unknown>;
      mergedCredsJson = {
        ...(instance.metadata ?? {}),
        ...vaultJson,
        ...credsJsonPatch,
      };
    } else {
      // NONE-mode vaultless instance (e.g. generic_http/NONE) — no vault to load.
      mergedCredsJson = {
        ...(instance.metadata ?? {}),
        ...credsJsonPatch,
      };
    }

    this.logger.debug(`testInstance org=${organizationId} vendor=${vendor} instanceId=${connectorInstanceId} patchKeys=[${Object.keys(credsJsonPatch).join(',')}]`);

    // SSRF guard: testInstance bypasses validateCredsShape, but the runner test adapter
    // opens a socket / HTTP request to the merged creds' host/URL — so a caller could
    // probe internal hosts via a crafted credsJsonPatch. Apply the same DNS-resolving
    // host/URL guard the create path runs, BEFORE dispatching to the adapter.
    await this.enforceSchemaRegisteredUrlSsrfGuard(vendor, mergedCredsJson);

    // validateAndRun shape-validates then dispatches to the runner adapter.
    // The merged payload is NEVER logged (every field is a candidate secret).
    return this.connectorRegistry.validateAndRun(vendor, mergedCredsJson);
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
          await this.validateCredsShape(connector, connector.authType, dto.credsJson);
        }
        return this.probeS3(dto.credsJson ?? {}, dto.metadata ?? {});
      }
      case ConnectorAuthTypeENUM.SFTP: {
        if (dto.credsJson !== undefined) {
          await this.validateCredsShape(connector, connector.authType, dto.credsJson);
        }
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
      await this.enforceUrlSsrfGuard(endpoint, 'endpoint', 'S3');
    }

    const client = new S3Client({
      region,
      credentials: { accessKeyId, secretAccessKey },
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
   * Validates the shape of credsJson against the per-(vendor, authType) DTO.
   * Multi-auth vendors (e.g. generic_http) dispatch by both connector.vendor
   * AND authType because the credential shape varies by mode.
   */
  private async validateCredsShape(connector: Connector, authType: ConnectorAuthTypeENUM, credsJson: Record<string, unknown>): Promise<void> {
    // Multi-auth vendor: generic_http
    if (connector.vendor === 'generic_http') {
      await this.validateGenericHttpCredsShape(authType, credsJson);
      return;
    }

    // Schema-driven validation: connectors with a registered credential schema
    // validate against the schema's field definitions rather than the per-auth-type
    // DTO. The canvas auth modal sends both vault-bound (password) and metadata-bound
    // (text) fields in credsJson — the per-auth-type DTOs only declare vault fields
    // and would reject legitimate metadata fields via forbidNonWhitelisted.
    // Additionally, auth types shared across vendors with different field sets
    // (e.g. AWS_ACCESS_KEY for SQS vs Bedrock) have DTOs that reflect one vendor's
    // shape and would reject another's.
    const registeredSchema = this.connectorRegistry.tryGetSchema(connector.vendor);
    if (registeredSchema) {
      this.validateCredsViaSchema(registeredSchema, connector.vendor, credsJson);
      // G7: SSRF guard for schema-registered connectors that accept user-supplied
      // base URLs or hostnames. Runs after shape validation so format errors
      // surface first. Uses DNS-resolving assertPublicUrlAsync (every env). Sec G7.
      await this.enforceSchemaRegisteredUrlSsrfGuard(connector.vendor, credsJson);
      // Field-FORMAT validation (@Matches / @IsPublicUrl) using the authType's DTO.
      // Tolerant options: validateCredsViaSchema already owns presence/required/unknown-field
      // and requiredWhen; this layer adds FORMAT on present, declared fields only.
      // skipMissingProperties tolerates vendor-divergent missing fields; forbidNonWhitelisted:false
      // tolerates legitimate metadata fields the DTO doesn't declare.
      const FormatDto = CREDS_FORMAT_DTO_BY_AUTH_TYPE[authType];
      if (FormatDto) {
        const instance = plainToInstance(FormatDto, credsJson);
        const formatErrors = await validate(instance, { skipMissingProperties: true, forbidNonWhitelisted: false, whitelist: true });
        if (formatErrors.length > 0) {
          throw new BadRequestException({
            message: `Invalid credentials for '${connector.vendor}'`,
            errors: formatErrors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
      }
      return;
    }

    switch (authType) {
      case ConnectorAuthTypeENUM.SFTP: {
        const instance = plainToInstance(SftpCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid SFTP credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        // SSRF guard: reject hosts that resolve to loopback / RFC-1918 /
        // link-local / metadata ranges so a flow author with
        // CONNECTOR_INSTANCE_CREATE can't direct the runner to probe internal
        // services. enforceSftpHostSsrfGuard is DNS-resolving and runs in EVERY
        // env (the prod-only string-match gate + its DNS-rebinding hole were
        // removed — Task 1.1 / sec G6). The thrown shape is shared with the
        // fast-path credsJsonPatch validator so an edit touching `host` alone
        // (without the full credsJson rotate) re-applies the same gate.
        await this.enforceSftpHostSsrfGuard(instance.host);
        break;
      }
      case ConnectorAuthTypeENUM.S3_ACCESS_KEY: {
        const instance = plainToInstance(S3CredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid S3 credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.BOT_TOKEN: {
        const instance = plainToInstance(SlackBotTokenCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Slack credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.MTLS_OAUTH2: {
        const instance = plainToInstance(AdpMTLSOAuth2CredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid ADP credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.API_KEY: {
        // Generic api-key shape — every vendor-specific format check
        // (Stripe sk_*, HubSpot pat-*, etc.) runs in make<Vendor>Client at
        // the runner runtime. The DTO only enforces non-empty + length cap.
        const instance = plainToInstance(ApiKeyCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid API key credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.AZURE_BLOB_KEY: {
        const instance = plainToInstance(AzureBlobCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Azure Blob credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.SALESFORCE_USERPASS: {
        const instance = plainToInstance(SalesforceUserpassCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Salesforce credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.GOOGLE_OAUTH2: {
        // The JSON-paste fallback hits this path; the OAuth popup never does
        // (it bypasses ConnectorInstanceService.create entirely). Validate
        // the 3-field input shape — expandGoogleOAuth2InputToEnvelope will
        // convert it to the full 4-field envelope before split.
        const instance = plainToInstance(GoogleOAuth2CredentialsInputDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Google credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.GOOGLE_SERVICE_ACCOUNT: {
        const instance = plainToInstance(GoogleServiceAccountCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Google Service Account credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.ZENDESK_API_TOKEN: {
        const instance = plainToInstance(ZendeskApiTokenCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Zendesk credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.ZENDESK_OAUTH2: {
        const instance = plainToInstance(ZendeskOAuth2CredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Zendesk OAuth2 credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.GITHUB_PAT: {
        const instance = plainToInstance(GitHubPatCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid GitHub PAT credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.GITHUB_APP: {
        const instance = plainToInstance(GitHubAppCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid GitHub App credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.MICROSOFT_OAUTH2: {
        const instance = plainToInstance(MicrosoftOAuth2CredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Microsoft 365 credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.SNOWFLAKE_KEYPAIR: {
        const instance = plainToInstance(SnowflakeKeypairCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Snowflake key-pair credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.SNOWFLAKE_PASSWORD: {
        const instance = plainToInstance(SnowflakePasswordCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Snowflake password credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.DATABRICKS_PAT: {
        const instance = plainToInstance(DatabricksPatCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Databricks PAT credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.AWS_ACCESS_KEY: {
        const instance = plainToInstance(AwsAccessKeyCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid AWS SQS credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.KAFKA_SASL: {
        const instance = plainToInstance(KafkaSaslCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Kafka SASL credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.AIRTABLE_PAT: {
        const instance = plainToInstance(AirtablePatCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Airtable credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.AIRTABLE_OAUTH2: {
        const instance = plainToInstance(AirtableOAuth2CredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Airtable OAuth2 credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.NOTION_INTERNAL: {
        const instance = plainToInstance(NotionInternalCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Notion credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.NOTION_OAUTH2: {
        const instance = plainToInstance(NotionOAuth2CredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Notion OAuth2 credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.INTERCOM_ACCESS_TOKEN: {
        const instance = plainToInstance(IntercomAccessTokenCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Intercom credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.INTERCOM_OAUTH2: {
        const instance = plainToInstance(IntercomOAuth2CredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Intercom OAuth2 credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.SHOPIFY_ACCESS_TOKEN: {
        const instance = plainToInstance(ShopifyAccessTokenCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Shopify credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.SHOPIFY_OAUTH2: {
        const instance = plainToInstance(ShopifyOAuth2CredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Shopify OAuth2 credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.JIRA_API_TOKEN: {
        const instance = plainToInstance(JiraApiTokenCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Jira credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.JIRA_OAUTH2: {
        const instance = plainToInstance(JiraOAuth2CredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Jira OAuth2 credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.XERO_OAUTH2: {
        const instance = plainToInstance(XeroOAuth2CredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Xero OAuth2 credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.QUICKBOOKS_OAUTH2: {
        const instance = plainToInstance(QuickbooksOAuth2CredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid QuickBooks Online OAuth2 credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.LINKEDIN_OAUTH2: {
        const instance = plainToInstance(LinkedinOAuth2CredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid LinkedIn OAuth2 credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.ZOOM_OAUTH2: {
        const instance = plainToInstance(ZoomOAuth2CredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Zoom OAuth2 credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.MARKETO_OAUTH2: {
        // Marketo uses server-to-server client_credentials — no browser OAuth flow.
        // Validate the three user-supplied fields: munchkinId (format-validated),
        // clientId (length), clientSecret (length, stored in Vault only).
        const instance = plainToInstance(MarketoOAuth2CredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Marketo credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        // Verify the credentials by minting a test token + probing leads/describe.
        // This confirms both the munchkinId resolves and the client credentials are valid.
        const testResult = await this.marketoToken.testCredentials(credsJson.munchkinId as string, credsJson.clientId as string, credsJson.clientSecret as string);
        if (!testResult.ok) {
          throw new BadRequestException({
            message: `Marketo credentials test failed: ${testResult.reason}`,
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.LINEAR_API_KEY: {
        const instance = plainToInstance(LinearApiKeyCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Linear credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.LINEAR_OAUTH2: {
        const instance = plainToInstance(LinearOAuth2CredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Linear OAuth2 credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.REDIS_CONNECTION: {
        const instance = plainToInstance(RedisConnectionCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Redis connection credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        // SSRF guard: block loopback / RFC-1918 / link-local / metadata hosts (H1)
        await this.enforceHostSsrfGuard(instance.host, 'Redis');
        break;
      }
      case ConnectorAuthTypeENUM.RABBITMQ_USERPASS: {
        const instance = plainToInstance(RabbitMqUserpassCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid RabbitMQ credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        // SSRF guard: block loopback / RFC-1918 / link-local / metadata hosts (H2)
        await this.enforceHostSsrfGuard(instance.host, 'RabbitMQ');
        break;
      }
      case ConnectorAuthTypeENUM.OLLAMA_CONNECTION: {
        const instance = plainToInstance(OllamaCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Ollama credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.PAYPAL_OAUTH2: {
        const instance = plainToInstance(PaypalOAuth2CredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid PayPal credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        // Validate by minting a test token — proves clientId + clientSecret are valid
        // for the chosen environment. Token is discarded after validation.
        await this.paypalToken.mintToken(instance.environment, instance.clientId, instance.clientSecret);
        break;
      }
      case ConnectorAuthTypeENUM.RINGCENTRAL_OAUTH2: {
        // RingCentral uses authorization-code OAuth2 — no token-mint step here.
        // Callback already completed the code exchange and stored tokens in Vault.
        const instance = plainToInstance(RingcentralOAuth2CredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid RingCentral OAuth2 credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.PINTEREST_OAUTH2: {
        // Pinterest uses authorization-code OAuth2 — no token-mint step here.
        // Callback already completed the code exchange and stored tokens in Vault.
        const instance = plainToInstance(PinterestOAuth2CredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Pinterest OAuth2 credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.SFMC_OAUTH2: {
        // SFMC uses server-to-server client_credentials — no browser OAuth flow.
        // Validate the three user-supplied fields: subdomain (TSSD, format-validated),
        // clientId (length), clientSecret (length, stored in Vault only).
        const instance = plainToInstance(SfmcOAuth2CredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid SFMC credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        // Verify credentials by minting a test token — proves subdomain + client credentials are valid.
        const testResult = await this.sfmcToken.testCredentials(credsJson.subdomain as string, credsJson.clientId as string, credsJson.clientSecret as string);
        if (!testResult.ok) {
          throw new BadRequestException({
            message: `SFMC credentials test failed: ${testResult.reason}`,
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.PAYLOCITY_OAUTH2: {
        // Paylocity uses server-to-server client_credentials — no browser OAuth flow.
        // Validate the three user-supplied fields: companyId (alphanumeric, path param),
        // clientId (length), clientSecret (length, stored in Vault only).
        const instance = plainToInstance(PaylocityOAuth2CredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Paylocity credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        // Verify credentials by minting a test token — proves clientId + clientSecret are valid
        // for the WebLinkAPI scope.
        const testResult = await this.paylocityToken.testCredentials(credsJson.clientId as string, credsJson.clientSecret as string);
        if (!testResult.ok) {
          throw new BadRequestException({
            message: `Paylocity credentials test failed: ${testResult.reason}`,
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.CVENT_OAUTH2: {
        // Cvent uses server-to-server client_credentials — no browser OAuth flow.
        // Validate the two user-supplied fields: clientId (length) and
        // clientSecret (length, stored in Vault only).
        const instance = plainToInstance(CventOAuth2CredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Cvent credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        // Verify credentials by minting a test token — proves clientId + clientSecret are valid.
        const cventTestResult = await this.cventToken.testCredentials(credsJson.clientId as string, credsJson.clientSecret as string);
        if (!cventTestResult.ok) {
          throw new BadRequestException({
            message: `Cvent credentials test failed: ${cventTestResult.reason}`,
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.AZURE_COSMOS_KEY: {
        // Cosmos DB master-key auth — no browser OAuth flow, no JIT token mint.
        // Validate endpoint (https://<account>.documents.azure.com:443/) and key (base64).
        const cosmosInstance = plainToInstance(AzureCosmosKeyCredentialsDTO, credsJson);
        const cosmosErrors = await validate(cosmosInstance, { whitelist: true, forbidNonWhitelisted: true });
        if (cosmosErrors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Azure Cosmos DB credentials',
            errors: cosmosErrors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.COUPA_OAUTH2: {
        // Coupa uses server-to-server client_credentials — no browser OAuth flow.
        // Validate the three user-supplied fields: instanceName (subdomain regex, SSRF guard),
        // clientId (length), clientSecret (length, stored in Vault only).
        const coupaInstance = plainToInstance(CoupaOAuth2CredentialsDTO, credsJson);
        const coupaErrors = await validate(coupaInstance, { whitelist: true, forbidNonWhitelisted: true });
        if (coupaErrors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Coupa credentials',
            errors: coupaErrors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        // Verify credentials by minting a test token — proves instanceName subdomain is reachable
        // and the clientId + clientSecret are valid.
        const coupaTestResult = await this.coupaToken.testCredentials(credsJson.instanceName as string, credsJson.clientId as string, credsJson.clientSecret as string);
        if (!coupaTestResult.ok) {
          throw new BadRequestException({
            message: `Coupa credentials test failed: ${coupaTestResult.reason}`,
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.POSTGRES_USERPASS: {
        const instance = plainToInstance(PostgresCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid Postgres credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        // SSRF guard: these connectors open a raw TCP socket to the supplied host,
        // so the loopback / RFC-1918 / link-local / metadata blocklist applies (R-1.4).
        await this.enforceHostSsrfGuard(instance.host, 'Postgres');
        break;
      }
      case ConnectorAuthTypeENUM.MYSQL_USERPASS: {
        const instance = plainToInstance(MysqlCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid MySQL credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        await this.enforceHostSsrfGuard(instance.host, 'MySQL');
        break;
      }
      case ConnectorAuthTypeENUM.MSSQL_USERPASS: {
        const instance = plainToInstance(MssqlCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid MSSQL credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        // MSSQL DTO names the host field `server`, not `host`.
        await this.enforceHostSsrfGuard(instance.server, 'MSSQL');
        break;
      }
      case ConnectorAuthTypeENUM.MONGODB_CONNECTION_STRING: {
        // MongoDB credential — connectionString (Vault, password-typed) + optional database (metadata).
        // Validates the shape via MongoDbConnectionStringCredentialsDTO.
        // NOTE: `mongodb` is schema-registered, so this switch-case is UNREACHABLE for it
        // (the schema path early-returns above). The connectionString SSRF guard now lives in
        // enforceSchemaRegisteredUrlSsrfGuard (case 'mongodb', DNS-resolving) + the runner's
        // makeMongoClient. See docs/security-audit/2026-05-31-connector-ssrf-completeness-findings.md.
        const instance = plainToInstance(MongoDbConnectionStringCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid MongoDB credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      case ConnectorAuthTypeENUM.WOOCOMMERCE_API_KEY: {
        // WooCommerce credential — storeUrl (metadata, text-typed) + consumerKey (Vault) + consumerSecret (Vault).
        // Validates the shape via WoocommerceApiKeyCredentialsDTO.
        // SSRF on storeUrl is enforced on the schema-registered path above
        // (enforceSchemaRegisteredUrlSsrfGuard, case 'woocommerce') — woocommerce
        // has a registered schema, so this non-schema fallthrough arm is a
        // belt-and-braces shape check. (S7 resolved — Task 1.1.)
        // Audit ref: 2026-05-29-runner-connectors-security.md [CRITICAL]
        const instance = plainToInstance(WoocommerceApiKeyCredentialsDTO, credsJson);
        const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
        if (errors.length > 0) {
          throw new BadRequestException({
            message: 'Invalid WooCommerce credentials',
            errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
          });
        }
        break;
      }
      default:
        // credsJson supplied for an auth type not yet supported for inline credential
        // entry (BEARER, BASIC_AUTH, NONE, etc.). Callers must use the secretRefId
        // link path for these vendors during the Phase 4 transition.
        throw new BadRequestException({
          message: `Inline credsJson is not yet supported for authType='${authType}'. Use the secretRefId field to link an existing SecretRef instead.`,
          code: 'CREDS_JSON_NOT_YET_SUPPORTED',
        });
    }
  }

  /**
   * Validates a `credsJsonPatch` against the runner schema AND the vendor's
   * class-validator DTO for the fast-path dispatch in `update`.
   *
   * Unlike `validateCredsShape`, this does NOT require every required field to
   * be present — the patch is a partial overlay on `instance.metadata`, and
   * vault-resident fields are by definition absent from a fast-path patch.
   *
   * The contract is:
   *   1. Every key in the patch must be a declared schema field (the schema's
   *      unknown-key gate). A typo from the modal must not silently land on
   *      `metadata` and corrupt the row's shape.
   *   2. Each value must match the declared schema field type's primitive
   *      kind (string for text/url/password/pem/select; number for number).
   *   3. Each present field must satisfy the per-vendor DTO's class-validator
   *      decorators (`@Matches`, `@IsUrl`, `@Length`, etc.). `skipMissingProperties`
   *      keeps a partial patch from failing on absent required fields — only
   *      the keys actually present in the patch are validated.
   *   4. For SFTP, when the patch contains `host`, re-apply the production
   *      SSRF blocklist guard so a fast-path edit can't sneak a private IP
   *      past the same gate `create` enforces.
   *
   * Caller has already ensured `patchTouchesSecretsOrDiscriminator === false`,
   * so the patch contains only metadata-classified non-discriminator fields by
   * construction.
   */
  private async validateMetadataPatch(connector: Connector, authType: ConnectorAuthTypeENUM, schema: CredentialSchemaDTO, patch: Record<string, unknown>): Promise<void> {
    const fieldByKey = new Map(schema.fields.map((f) => [f.key, f]));
    const errors: Array<{ property: string; constraints: Record<string, string> }> = [];
    for (const [key, value] of Object.entries(patch)) {
      const field = fieldByKey.get(key);
      if (!field) {
        errors.push({
          property: key,
          constraints: { unknown: `'${key}' is not a declared credential field for vendor '${schema.vendor}'` },
        });
        continue;
      }
      // Schema-driven primitive-kind check. Tighter format validation runs
      // below via the per-vendor class-validator DTO.
      const expected = field.type === 'number' ? 'number' : 'string';
      if (typeof value !== expected) {
        errors.push({
          property: key,
          constraints: { type: `'${key}' must be a ${expected} (schema type '${field.type}')` },
        });
      }
    }
    if (errors.length > 0) {
      throw new BadRequestException({
        message: 'Invalid credsJsonPatch',
        errors,
      });
    }

    // Class-validator pass: pick the per-vendor DTO and run its decorators
    // against the partial patch. `skipMissingProperties: true` is load-bearing
    // — decorators on properties NOT present in the patch are skipped so a
    // partial overlay can't fail on absent required fields. Decorators on
    // properties present in the patch (regex, URL parse, length) DO fire,
    // which is what catches the post-Task-29 fast-path validation gap.
    //
    // `whitelist: true` is set WITHOUT `forbidNonWhitelisted: true` because
    // the schema-driven unknown-key block above already rejects extra keys;
    // adding the class-validator gate here would double-report on a typo.
    const DtoClass = this.getCredsDTOClass(connector, authType);
    if (DtoClass) {
      const instance = plainToInstance(DtoClass, patch);
      const dtoErrors = await validate(instance, {
        whitelist: true,
        skipMissingProperties: true,
      });
      if (dtoErrors.length > 0) {
        throw new BadRequestException({
          message: 'Invalid credsJsonPatch',
          errors: dtoErrors.map((e) => ({ property: e.property, constraints: e.constraints })),
        });
      }
    }

    // SSRF guard on a fast-path metadata edit. A patch to a URL/host field
    // (e.g. elasticsearch.baseUrl, woocommerce.storeUrl, sftp.host) must re-run
    // the SAME DNS-resolving guard that `create` / the rotate path enforces —
    // the class-validator DTO above only checks hostname FORMAT, not address
    // class, so without this a fast-patch could repoint a saved connection at a
    // private IP and slip past the create-time gate.
    //
    // Routes through the SINGLE central, schema-driven dispatcher rather than a
    // per-vendor `if`-ladder (which silently drifted from the create-path switch
    // every time a vendor was added). It no-ops on any vendor/field not present
    // in the patch, so passing the partial patch is safe. (Task 1.1 PATTERN-SSRF)
    await this.enforceSchemaRegisteredUrlSsrfGuard(connector.vendor, patch);
  }

  /**
   * Returns the per-(vendor, authType) credentials DTO class used by
   * class-validator, or null if no DTO is registered for the pair. Shared by
   * `validateMetadataPatch` so the fast-path edit gets the same format
   * decorators that `validateCredsShape` would have applied on a full rotate.
   *
   * Kept separate from `validateCredsShape` / `validateGenericHttpCredsShape`
   * because those two methods carry per-vendor error messages
   * (`'Invalid S3 credentials'`, `'Invalid Slack credentials'`, etc.) that
   * external callers may pivot on. The picker returns just the class; the
   * caller (here, validateMetadataPatch) supplies its own thrown shape.
   */
  private getCredsDTOClass(connector: Connector, authType: ConnectorAuthTypeENUM): (new () => object) | null {
    if (connector.vendor === 'generic_http') {
      switch (authType) {
        case ConnectorAuthTypeENUM.NONE:
          return GenericHttpNoneCredentialsDTO;
        case ConnectorAuthTypeENUM.BEARER:
          return GenericHttpBearerCredentialsDTO;
        case ConnectorAuthTypeENUM.BASIC:
          return GenericHttpBasicCredentialsDTO;
        case ConnectorAuthTypeENUM.API_KEY:
          return GenericHttpApiKeyCredentialsDTO;
        case ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS:
          return GenericHttpOAuth2ClientCredentialsCredentialsDTO;
        default:
          return null;
      }
    }
    switch (authType) {
      case ConnectorAuthTypeENUM.SFTP:
        return SftpCredentialsDTO;
      case ConnectorAuthTypeENUM.S3_ACCESS_KEY:
        return S3CredentialsDTO;
      case ConnectorAuthTypeENUM.BOT_TOKEN:
        return SlackBotTokenCredentialsDTO;
      case ConnectorAuthTypeENUM.MTLS_OAUTH2:
        return AdpMTLSOAuth2CredentialsDTO;
      case ConnectorAuthTypeENUM.API_KEY:
        return ApiKeyCredentialsDTO;
      case ConnectorAuthTypeENUM.AZURE_BLOB_KEY:
        return AzureBlobCredentialsDTO;
      case ConnectorAuthTypeENUM.SALESFORCE_USERPASS:
        return SalesforceUserpassCredentialsDTO;
      case ConnectorAuthTypeENUM.GOOGLE_OAUTH2:
        return GoogleOAuth2CredentialsInputDTO;
      case ConnectorAuthTypeENUM.GOOGLE_SERVICE_ACCOUNT:
        return GoogleServiceAccountCredentialsDTO;
      case ConnectorAuthTypeENUM.ZENDESK_API_TOKEN:
        return ZendeskApiTokenCredentialsDTO;
      case ConnectorAuthTypeENUM.ZENDESK_OAUTH2:
        return ZendeskOAuth2CredentialsDTO;
      case ConnectorAuthTypeENUM.GITHUB_PAT:
        return GitHubPatCredentialsDTO;
      case ConnectorAuthTypeENUM.GITHUB_APP:
        return GitHubAppCredentialsDTO;
      case ConnectorAuthTypeENUM.MICROSOFT_OAUTH2:
        return MicrosoftOAuth2CredentialsDTO;
      case ConnectorAuthTypeENUM.SNOWFLAKE_KEYPAIR:
        return SnowflakeKeypairCredentialsDTO;
      case ConnectorAuthTypeENUM.SNOWFLAKE_PASSWORD:
        return SnowflakePasswordCredentialsDTO;
      case ConnectorAuthTypeENUM.DATABRICKS_PAT:
        return DatabricksPatCredentialsDTO;
      case ConnectorAuthTypeENUM.AIRTABLE_PAT:
        return AirtablePatCredentialsDTO;
      case ConnectorAuthTypeENUM.AIRTABLE_OAUTH2:
        return AirtableOAuth2CredentialsDTO;
      case ConnectorAuthTypeENUM.NOTION_INTERNAL:
        return NotionInternalCredentialsDTO;
      case ConnectorAuthTypeENUM.NOTION_OAUTH2:
        return NotionOAuth2CredentialsDTO;
      case ConnectorAuthTypeENUM.INTERCOM_ACCESS_TOKEN:
        return IntercomAccessTokenCredentialsDTO;
      case ConnectorAuthTypeENUM.INTERCOM_OAUTH2:
        return IntercomOAuth2CredentialsDTO;
      case ConnectorAuthTypeENUM.SHOPIFY_ACCESS_TOKEN:
        return ShopifyAccessTokenCredentialsDTO;
      case ConnectorAuthTypeENUM.SHOPIFY_OAUTH2:
        return ShopifyOAuth2CredentialsDTO;
      case ConnectorAuthTypeENUM.JIRA_API_TOKEN:
        return JiraApiTokenCredentialsDTO;
      case ConnectorAuthTypeENUM.JIRA_OAUTH2:
        return JiraOAuth2CredentialsDTO;
      case ConnectorAuthTypeENUM.XERO_OAUTH2:
        return XeroOAuth2CredentialsDTO;
      case ConnectorAuthTypeENUM.QUICKBOOKS_OAUTH2:
        return QuickbooksOAuth2CredentialsDTO;
      case ConnectorAuthTypeENUM.LINKEDIN_OAUTH2:
        return LinkedinOAuth2CredentialsDTO;
      case ConnectorAuthTypeENUM.ZOOM_OAUTH2:
        return ZoomOAuth2CredentialsDTO;
      case ConnectorAuthTypeENUM.MARKETO_OAUTH2:
        return MarketoOAuth2CredentialsDTO;
      case ConnectorAuthTypeENUM.LINEAR_API_KEY:
        return LinearApiKeyCredentialsDTO;
      case ConnectorAuthTypeENUM.LINEAR_OAUTH2:
        return LinearOAuth2CredentialsDTO;
      case ConnectorAuthTypeENUM.REDIS_CONNECTION:
        return RedisConnectionCredentialsDTO;
      case ConnectorAuthTypeENUM.RABBITMQ_USERPASS:
        return RabbitMqUserpassCredentialsDTO;
      case ConnectorAuthTypeENUM.OLLAMA_CONNECTION:
        return OllamaCredentialsDTO;
      case ConnectorAuthTypeENUM.RINGCENTRAL_OAUTH2:
        return RingcentralOAuth2CredentialsDTO;
      case ConnectorAuthTypeENUM.PINTEREST_OAUTH2:
        return PinterestOAuth2CredentialsDTO;
      case ConnectorAuthTypeENUM.SFMC_OAUTH2:
        return SfmcOAuth2CredentialsDTO;
      case ConnectorAuthTypeENUM.PAYLOCITY_OAUTH2:
        return PaylocityOAuth2CredentialsDTO;
      case ConnectorAuthTypeENUM.CVENT_OAUTH2:
        return CventOAuth2CredentialsDTO;
      case ConnectorAuthTypeENUM.COUPA_OAUTH2:
        return CoupaOAuth2CredentialsDTO;
      case ConnectorAuthTypeENUM.AZURE_COSMOS_KEY:
        return AzureCosmosKeyCredentialsDTO;
      case ConnectorAuthTypeENUM.MONGODB_CONNECTION_STRING:
        return MongoDbConnectionStringCredentialsDTO;
      case ConnectorAuthTypeENUM.WOOCOMMERCE_API_KEY:
        return WoocommerceApiKeyCredentialsDTO;
      default:
        return null;
    }
  }

  /**
   * Schema-driven credential validation. Checks that all required fields are
   * present, no unknown fields are included, and field types match (string vs
   * number). Mirrors ConnectorRegistryService.validateFieldsShape but runs at
   * save time (not just test time).
   */
  private validateCredsViaSchema(schema: CredentialSchemaDTO, vendor: string, credsJson: Record<string, unknown>): void {
    const byKey = new Map(schema.fields.map((f) => [f.key, f]));
    const errors: Array<{ property: string; constraints: Record<string, string> }> = [];

    for (const key of Object.keys(credsJson)) {
      if (!byKey.has(key)) {
        errors.push({ property: key, constraints: { unknown: `'${key}' is not a declared field for '${vendor}'` } });
      }
    }

    for (const field of schema.fields) {
      const value = credsJson[field.key];
      // A field with `requiredWhen` is required only when its condition holds against
      // the submitted creds. The condition's `equals` may be a scalar or an array of
      // accepted values (CredentialFieldRequiredWhenDTO). Previously any `requiredWhen`
      // field was treated as unconditionally optional, so e.g. an SFTP key passphrase
      // went unenforced even when authMode demanded it.
      let isRequired = field.required;
      if (field.requiredWhen !== undefined) {
        const target = field.requiredWhen.equals;
        const actual = credsJson[field.requiredWhen.fieldKey];
        isRequired = Array.isArray(target) ? typeof actual === 'string' && target.includes(actual) : actual === target;
      }
      if (isRequired && (value === undefined || value === null || value === '')) {
        errors.push({ property: field.key, constraints: { required: `'${field.key}' is required` } });
      }
      if (value !== undefined && value !== null && value !== '') {
        const expected = field.type === 'number' ? 'number' : 'string';
        if (typeof value !== expected) {
          errors.push({ property: field.key, constraints: { type: `'${field.key}' must be a ${expected}` } });
        }
      }
    }

    if (errors.length > 0) {
      throw new BadRequestException({ message: `Invalid credentials for '${vendor}'`, errors });
    }
  }

  /**
   * DNS-resolving SSRF guard for SFTP `host`. Shared by `validateCredsShape`
   * (full credsJson) and `validateMetadataPatch` (fast-path partial patch) so
   * both code paths enforce the same gate.
   *
   * Uses `assertPublicUrlAsync` from `@kineticflux/shared-dto/network` — every
   * environment, DNS-resolving (closes the DNS-rebinding hole). Replaces the
   * legacy prod-only inline blocklist (sec G6).
   */
  private async enforceSftpHostSsrfGuard(host: unknown): Promise<void> {
    if (typeof host !== 'string') return;
    try {
      await assertPublicUrlAsync(`https://${host}`, 'host');
    } catch {
      throw new BadRequestException({
        message: 'Invalid SFTP credentials',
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
   * Uses `assertPublicUrlAsync` from `@kineticflux/shared-dto/network` — every
   * environment, DNS-resolving (closes the DNS-rebinding hole). Replaces the
   * legacy prod-only `isBlockedSsrfHostname` (sec G6).
   */
  private async enforceHostSsrfGuard(host: unknown, vendorLabel: string): Promise<void> {
    if (typeof host !== 'string') return;
    try {
      await assertPublicUrlAsync(`https://${host}`, 'host');
    } catch {
      throw new BadRequestException({
        message: `Invalid ${vendorLabel} credentials`,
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
   * (Task 1.1 PATTERN-SSRF). No-ops for vendors with no URL/host field.
   */
  async enforceCredentialFieldsSsrfGuard(vendor: string, fields: Record<string, unknown>): Promise<void> {
    await this.enforceSchemaRegisteredUrlSsrfGuard(vendor, fields);
  }

  /**
   * Dispatch SSRF guards for the G7 union of schema-registered connectors that
   * carry user-supplied base URLs or hostnames. Called from `validateCredsShape`
   * after `validateCredsViaSchema` confirms field shape. Sec G7.
   */
  private async enforceSchemaRegisteredUrlSsrfGuard(vendor: string, credsJson: Record<string, unknown>): Promise<void> {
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
        // loginUrl was only checked by @IsUrl (string-only, no DNS). DNS-resolving guard.
        await this.enforceUrlSsrfGuard(credsJson.loginUrl, 'loginUrl', 'Salesforce');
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
      // Validate the fully-qualified host so a DNS-rebinding attack on the constructed
      // hostname is caught (same pattern as onelogin).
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
      // The runner validates format but NOT DNS — a DNS-rebinding attack via a
      // real zendesk subdomain pointing at a private IP is still possible without
      // this guard. Guard the fully-qualified constructed host.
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
  private async enforceMongoConnectionStringSsrfGuard(connectionString: unknown): Promise<void> {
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
        message: 'Invalid MongoDB credentials',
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
  private async enforceKafkaBrokersSsrfGuard(brokers: unknown): Promise<void> {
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
   * WooCommerce, Splunk, GitLab, Zuora, Shopware, Okta, Canvas at validate time.
   *
   * Sec G7.
   */
  private async enforceUrlSsrfGuard(rawUrl: unknown, field: string, vendorLabel: string): Promise<void> {
    if (typeof rawUrl !== 'string' || !rawUrl) return;

    // DNS-resolving guard in EVERY environment (no NODE_ENV gate) — matches
    // enforceHostSsrfGuard / enforceSftpHostSsrfGuard. The previous prod-only
    // gate fell back to the sync literal-IP check in dev/test, which could NOT
    // catch a DNS-rebinding hostname that resolves to a private IP — so a
    // URL-bearing vendor (elasticsearch, splunk, woocommerce, gitlab, zuora,
    // shopware, connectwise, …) was under-guarded everywhere except prod. The
    // single guard closes that divergence (Task 1.1 / sec G7). Tests mock
    // assertPublicUrlAsync at the module boundary, so the every-env switch is
    // transparent to them.
    try {
      await assertPublicUrlAsync(rawUrl, field);
    } catch {
      throw new BadRequestException({
        message: `Invalid ${vendorLabel} credentials`,
        errors: [
          {
            property: field,
            constraints: { ssrf: `${field} must not resolve to a loopback / private / link-local / metadata address` },
          },
        ],
      });
    }
  }

  /**
   * Per-mode validation for the multi-auth generic_http vendor.
   * Each mode (NONE / BEARER / BASIC / API_KEY / OAUTH2_CLIENT_CREDENTIALS)
   * has its own credential DTO in shared-dto; this method picks the right one
   * and applies class-validator decorators.
   */
  private async validateGenericHttpCredsShape(authType: ConnectorAuthTypeENUM, credsJson: Record<string, unknown>): Promise<void> {
    const throwInvalid = async (DtoClass: new () => object): Promise<void> => {
      const instance = plainToInstance(DtoClass, credsJson);
      const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
      if (errors.length > 0) {
        throw new BadRequestException({
          message: 'Invalid generic_http credentials',
          errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
        });
      }
    };

    switch (authType) {
      case ConnectorAuthTypeENUM.NONE:
        await throwInvalid(GenericHttpNoneCredentialsDTO);
        return;
      case ConnectorAuthTypeENUM.BEARER:
        await throwInvalid(GenericHttpBearerCredentialsDTO);
        return;
      case ConnectorAuthTypeENUM.BASIC:
        await throwInvalid(GenericHttpBasicCredentialsDTO);
        return;
      case ConnectorAuthTypeENUM.API_KEY:
        await throwInvalid(GenericHttpApiKeyCredentialsDTO);
        return;
      case ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS:
        await throwInvalid(GenericHttpOAuth2ClientCredentialsCredentialsDTO);
        return;
      default:
        throw new BadRequestException({
          message: `generic_http does not support authType='${authType}'`,
          code: 'GENERIC_HTTP_AUTHTYPE_NOT_SUPPORTED',
        });
    }
  }

  /**
   * Splits a validated credsJson into:
   *   - `vaultJson`: the subset that is sensitive and goes to Vault as JSON string
   *   - `metadata`: the non-sensitive defaults that live on `connector_instances.metadata`
   *
   * Classification is driven entirely by the runner's per-vendor
   * `CredentialSchemaDTO` via `splitCredsByClassification` — field `type` is the
   * single source of truth ('password' | 'file' | 'pem' → vault; everything else
   * → metadata). This eliminates the duplication between the runner schema and a
   * local svc switch that previously caused ADP `clientId` (declared `'text'`)
   * to be miscategorised as a vault field.
   *
   * Fields that appear in the validated DTO but are NOT declared in the runner
   * schema (e.g. ADP `tokenUrl`, S3 `forcePathStyle`) are routed to metadata —
   * they are non-sensitive by construction (the DTO accepts them as primitives
   * the schema doesn't yet model). When Task 5 widens the registry, these
   * fields will be added to their respective schemas and the pre-strip step
   * becomes a no-op.
   */
  private splitCredsJson(connector: Connector, authType: ConnectorAuthTypeENUM, credsJson: Record<string, unknown>): { vaultJson: Record<string, unknown>; metadata: Record<string, unknown> } {
    const schema = this.connectorRegistry.tryGetSchema(connector.vendor);
    if (schema) {
      return this.splitViaSchema(schema, credsJson);
    }

    // Should not reach here — validateCredsShape rejects unsupported auth types before splitCredsJson is called
    throw new BadRequestException(`splitCredsJson: unsupported authType='${authType}'`);
  }

  /**
   * Schema-driven split. Fields whose key appears in `schema.fields` are
   * partitioned by the shared-dto `splitCredsByClassification` util (which
   * routes `'password' | 'file' | 'pem'` to vault, everything else to
   * metadata). Fields NOT in the schema (e.g. ADP `tokenUrl`, S3
   * `forcePathStyle`) are routed to metadata — they are accepted by the DTO
   * but not yet modelled in the runner schema, and by construction are not
   * the secret-typed primitives that belong in Vault. Task 5 widens the
   * registry to cover these, at which point the extra-fields branch below
   * becomes unreachable.
   */
  private splitViaSchema(schema: CredentialSchemaDTO, credsJson: Record<string, unknown>): { vaultJson: Record<string, unknown>; metadata: Record<string, unknown> } {
    const knownKeys = new Set(schema.fields.map((f) => f.key));
    const schemaFields: Record<string, unknown> = {};
    const extraFields: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(credsJson)) {
      if (knownKeys.has(key)) {
        schemaFields[key] = value;
      } else {
        extraFields[key] = value;
      }
    }
    const { metadata, vault } = splitCredsByClassification(schema, schemaFields);
    return {
      vaultJson: vault,
      metadata: { ...metadata, ...extraFields },
    };
  }

  /**
   * Convert the 3-field GoogleOAuth2CredentialsInputDTO that arrives via the
   * JSON-paste fallback into the persisted envelope shape by performing a
   * one-shot refresh→access exchange against Google's token endpoint. The
   * exchange is needed to capture `grantedScopes` (authoritative for the
   * `requiredScopes ⊆ grantedScopes` runtime check) and the user's
   * `googleAccountEmail` (for instance naming) before persistence.
   *
   * The post-expansion envelope contains only fields that survive on-disk:
   * `refreshToken`, `clientId`, `clientSecret`, `grantedScopes`,
   * `googleAccountEmail`. The exchange's `accessToken` /
   * `accessTokenExpiresAt` are intentionally dropped — `toGoogleSdkCredentials`
   * in the runner refreshes from `refreshToken` on every call, so caching the
   * access token here was always dead code (DTO comment: "callers should never
   * assume the access token is still valid").
   *
   * `splitViaSchema` then partitions the envelope by the Google schema:
   *   - vault:    `clientSecret` (password), `refreshToken` (password)
   *   - metadata: `clientId` (text), plus the non-schema extras
   *               `grantedScopes` + `googleAccountEmail`
   *
   * The popup OAuth path persists directly via GoogleOauthService.completeCallback
   * — that path never reaches this method.
   */
  private async expandGoogleOAuth2InputToEnvelope(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { clientId, clientSecret, refreshToken } = input as {
      clientId: string;
      clientSecret: string;
      refreshToken: string;
    };
    const exchanged = await this.googleOauth.exchangeUserSuppliedRefresh({
      clientId,
      clientSecret,
      refreshToken,
    });
    return {
      refreshToken: exchanged.refreshToken,
      // BYO path: carry the user's clientId + clientSecret on the envelope.
      // splitViaSchema persists clientId to metadata (type='text') and
      // clientSecret to vault (type='password'). The runner reads them back
      // to refresh access tokens — the platform GOOGLE_CLIENT_ID env binds
      // to a different Google project and Google would reject.
      clientId: exchanged.clientId,
      clientSecret: exchanged.clientSecret,
      grantedScopes: exchanged.grantedScopes,
      googleAccountEmail: exchanged.accountEmail,
    };
  }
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
 * True iff a metadata-merge produced no change. ConnectorInstance.metadata is a
 * plain JSON object (jsonb column), so a key-by-key compare on a stable key
 * ordering is sufficient and avoids pulling in a deep-equal dependency. Used by
 * the fast-path PATCH no-op guard. Both sides are treated as {} when null.
 */
function metadataUnchanged(before: Record<string, unknown> | null | undefined, after: Record<string, unknown>): boolean {
  const a = before ?? {};
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(after);
  if (aKeys.length !== bKeys.length) return false;
  // jsonb round-trips values as JSON, so a JSON compare per key is faithful and
  // order-independent for the value (nested objects compare structurally).
  return aKeys.every((k) => Object.prototype.hasOwnProperty.call(after, k) && JSON.stringify(a[k]) === JSON.stringify(after[k]));
}
