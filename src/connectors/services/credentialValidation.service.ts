import { BadRequestException, Injectable } from '@nestjs/common';
import {
  AdpMTLSOAuth2CredentialsDTO,
  ApiKeyCredentialsDTO,
  AwsSnsCredentialsDTO,
  AzureBlobCredentialsDTO,
  Connector,
  ConnectorAuthTypeENUM,
  CredentialSchemaDTO,
  DiscordWebhookCredentialsDTO,
  GenericHttpApiKeyCredentialsDTO,
  GenericHttpBasicCredentialsDTO,
  GenericHttpBearerCredentialsDTO,
  GenericHttpNoneCredentialsDTO,
  GenericHttpOAuth2ClientCredentialsCredentialsDTO,
  GoogleOAuth2CredentialsInputDTO,
  GoogleServiceAccountCredentialsDTO,
  MicrosoftOAuth2CredentialsDTO,
  S3CredentialsDTO,
  SalesforceUserpassCredentialsDTO,
  SendgridCredentialsDTO,
  SftpCredentialsDTO,
  SlackBotTokenCredentialsDTO,
  TwilioCredentialsDTO,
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
import { RabbitMqUserpassCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/rabbitmq-userpass-credentials.dto';
import { OllamaCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/ollama-credentials.dto';
import { XeroOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/xero-oauth2-credentials.dto';
import { QuickbooksOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/quickbooks-oauth2-credentials.dto';
import { LinkedinOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/linkedin-oauth2-credentials.dto';
import { ZoomOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/zoom-oauth2-credentials.dto';
import { MarketoOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/marketo-oauth2-credentials.dto';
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
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ConnectorRegistryService } from './connectorRegistry.service.js';
import { GoogleOauthService } from './googleOauth.service.js';
import { CredentialSsrfGuardService } from './credentialSsrfGuard.service.js';
import { MarketoTokenService } from './marketoToken.service.js';
import { PaypalTokenService } from './paypalToken.service.js';
import { SfmcTokenService } from './sfmcToken.service.js';
import { PaylocityTokenService } from './paylocityToken.service.js';
import { CventTokenService } from './cventToken.service.js';
import { CoupaTokenService } from './coupaToken.service.js';
import type { ValidationDeps, ValidationEntry } from '../internal/credentials/validation.types.js';
import { ALL_VALIDATION_ENTRIES } from '../internal/credentials/vendors/index.js';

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

// Pure-boilerplate validation arms: plainToInstance(dtoClass) → validate → throw
// `Invalid ${label} credentials`. Arms whose body deviates (a `postValidate` hook or a
// full-custom `validate`) live in their vendor file's `<vendor>ValidationEntries` and are
// aggregated via ALL_VALIDATION_ENTRIES. Order is irrelevant — the table is keyed by
// authType (duplicate-checked at module load).
const GENERIC_VALIDATION_ENTRIES: ValidationEntry[] = [
  { authType: ConnectorAuthTypeENUM.S3_ACCESS_KEY, dtoClass: S3CredentialsDTO, label: 'S3' },
  { authType: ConnectorAuthTypeENUM.BOT_TOKEN, dtoClass: SlackBotTokenCredentialsDTO, label: 'Slack' },
  { authType: ConnectorAuthTypeENUM.MTLS_OAUTH2, dtoClass: AdpMTLSOAuth2CredentialsDTO, label: 'ADP' },
  {
    // Generic api-key shape — every vendor-specific format check
    // (Stripe sk_*, HubSpot pat-*, etc.) runs in make<Vendor>Client at
    // the runner runtime. The DTO only enforces non-empty + length cap.
    authType: ConnectorAuthTypeENUM.API_KEY,
    dtoClass: ApiKeyCredentialsDTO,
    label: 'API key',
  },
  { authType: ConnectorAuthTypeENUM.AZURE_BLOB_KEY, dtoClass: AzureBlobCredentialsDTO, label: 'Azure Blob' },
  { authType: ConnectorAuthTypeENUM.SALESFORCE_USERPASS, dtoClass: SalesforceUserpassCredentialsDTO, label: 'Salesforce' },
  {
    // The JSON-paste fallback hits this path; the OAuth popup never does
    // (it bypasses ConnectorInstanceService.create entirely). Validate
    // the 3-field input shape — expandGoogleOAuth2InputToEnvelope will
    // convert it to the full 4-field envelope before split.
    authType: ConnectorAuthTypeENUM.GOOGLE_OAUTH2,
    dtoClass: GoogleOAuth2CredentialsInputDTO,
    label: 'Google',
  },
  { authType: ConnectorAuthTypeENUM.GOOGLE_SERVICE_ACCOUNT, dtoClass: GoogleServiceAccountCredentialsDTO, label: 'Google Service Account' },
  { authType: ConnectorAuthTypeENUM.ZENDESK_API_TOKEN, dtoClass: ZendeskApiTokenCredentialsDTO, label: 'Zendesk' },
  { authType: ConnectorAuthTypeENUM.ZENDESK_OAUTH2, dtoClass: ZendeskOAuth2CredentialsDTO, label: 'Zendesk OAuth2' },
  { authType: ConnectorAuthTypeENUM.GITHUB_PAT, dtoClass: GitHubPatCredentialsDTO, label: 'GitHub PAT' },
  { authType: ConnectorAuthTypeENUM.GITHUB_APP, dtoClass: GitHubAppCredentialsDTO, label: 'GitHub App' },
  { authType: ConnectorAuthTypeENUM.MICROSOFT_OAUTH2, dtoClass: MicrosoftOAuth2CredentialsDTO, label: 'Microsoft 365' },
  { authType: ConnectorAuthTypeENUM.SNOWFLAKE_KEYPAIR, dtoClass: SnowflakeKeypairCredentialsDTO, label: 'Snowflake key-pair' },
  { authType: ConnectorAuthTypeENUM.SNOWFLAKE_PASSWORD, dtoClass: SnowflakePasswordCredentialsDTO, label: 'Snowflake password' },
  { authType: ConnectorAuthTypeENUM.DATABRICKS_PAT, dtoClass: DatabricksPatCredentialsDTO, label: 'Databricks PAT' },
  { authType: ConnectorAuthTypeENUM.AWS_ACCESS_KEY, dtoClass: AwsAccessKeyCredentialsDTO, label: 'AWS SQS' },
  { authType: ConnectorAuthTypeENUM.KAFKA_SASL, dtoClass: KafkaSaslCredentialsDTO, label: 'Kafka SASL' },
  { authType: ConnectorAuthTypeENUM.AIRTABLE_PAT, dtoClass: AirtablePatCredentialsDTO, label: 'Airtable' },
  { authType: ConnectorAuthTypeENUM.AIRTABLE_OAUTH2, dtoClass: AirtableOAuth2CredentialsDTO, label: 'Airtable OAuth2' },
  { authType: ConnectorAuthTypeENUM.NOTION_INTERNAL, dtoClass: NotionInternalCredentialsDTO, label: 'Notion' },
  { authType: ConnectorAuthTypeENUM.NOTION_OAUTH2, dtoClass: NotionOAuth2CredentialsDTO, label: 'Notion OAuth2' },
  { authType: ConnectorAuthTypeENUM.INTERCOM_ACCESS_TOKEN, dtoClass: IntercomAccessTokenCredentialsDTO, label: 'Intercom' },
  { authType: ConnectorAuthTypeENUM.INTERCOM_OAUTH2, dtoClass: IntercomOAuth2CredentialsDTO, label: 'Intercom OAuth2' },
  { authType: ConnectorAuthTypeENUM.SHOPIFY_ACCESS_TOKEN, dtoClass: ShopifyAccessTokenCredentialsDTO, label: 'Shopify' },
  { authType: ConnectorAuthTypeENUM.SHOPIFY_OAUTH2, dtoClass: ShopifyOAuth2CredentialsDTO, label: 'Shopify OAuth2' },
  { authType: ConnectorAuthTypeENUM.JIRA_API_TOKEN, dtoClass: JiraApiTokenCredentialsDTO, label: 'Jira' },
  { authType: ConnectorAuthTypeENUM.JIRA_OAUTH2, dtoClass: JiraOAuth2CredentialsDTO, label: 'Jira OAuth2' },
  { authType: ConnectorAuthTypeENUM.XERO_OAUTH2, dtoClass: XeroOAuth2CredentialsDTO, label: 'Xero OAuth2' },
  { authType: ConnectorAuthTypeENUM.QUICKBOOKS_OAUTH2, dtoClass: QuickbooksOAuth2CredentialsDTO, label: 'QuickBooks Online OAuth2' },
  { authType: ConnectorAuthTypeENUM.LINKEDIN_OAUTH2, dtoClass: LinkedinOAuth2CredentialsDTO, label: 'LinkedIn OAuth2' },
  { authType: ConnectorAuthTypeENUM.ZOOM_OAUTH2, dtoClass: ZoomOAuth2CredentialsDTO, label: 'Zoom OAuth2' },
  { authType: ConnectorAuthTypeENUM.LINEAR_API_KEY, dtoClass: LinearApiKeyCredentialsDTO, label: 'Linear' },
  { authType: ConnectorAuthTypeENUM.LINEAR_OAUTH2, dtoClass: LinearOAuth2CredentialsDTO, label: 'Linear OAuth2' },
  { authType: ConnectorAuthTypeENUM.OLLAMA_CONNECTION, dtoClass: OllamaCredentialsDTO, label: 'Ollama' },
  {
    // RingCentral uses authorization-code OAuth2 — no token-mint step here.
    // Callback already completed the code exchange and stored tokens in Vault.
    authType: ConnectorAuthTypeENUM.RINGCENTRAL_OAUTH2,
    dtoClass: RingcentralOAuth2CredentialsDTO,
    label: 'RingCentral OAuth2',
  },
  {
    // Pinterest uses authorization-code OAuth2 — no token-mint step here.
    // Callback already completed the code exchange and stored tokens in Vault.
    authType: ConnectorAuthTypeENUM.PINTEREST_OAUTH2,
    dtoClass: PinterestOAuth2CredentialsDTO,
    label: 'Pinterest OAuth2',
  },
  {
    // Cosmos DB master-key auth — no browser OAuth flow, no JIT token mint.
    // Validate endpoint (https://<account>.documents.azure.com:443/) and key (base64).
    authType: ConnectorAuthTypeENUM.AZURE_COSMOS_KEY,
    dtoClass: AzureCosmosKeyCredentialsDTO,
    label: 'Azure Cosmos DB',
  },
  {
    // MongoDB credential — connectionString (Vault, password-typed) + optional database (metadata).
    // Validates the shape via MongoDbConnectionStringCredentialsDTO.
    // NOTE: `mongodb` is schema-registered, so this switch-case is UNREACHABLE for it
    // (the schema path early-returns above). The connectionString SSRF guard now lives in
    // enforceSchemaRegisteredUrlSsrfGuard (case 'mongodb', DNS-resolving) + the runner's
    // makeMongoClient. See docs/security-audit/2026-05-31-connector-ssrf-completeness-findings.md.
    authType: ConnectorAuthTypeENUM.MONGODB_CONNECTION_STRING,
    dtoClass: MongoDbConnectionStringCredentialsDTO,
    label: 'MongoDB',
  },
  {
    // WooCommerce credential — storeUrl (metadata, text-typed) + consumerKey (Vault) + consumerSecret (Vault).
    // Validates the shape via WoocommerceApiKeyCredentialsDTO.
    // SSRF on storeUrl is enforced on the schema-registered path above
    // (enforceSchemaRegisteredUrlSsrfGuard, case 'woocommerce') — woocommerce
    // has a registered schema, so this non-schema fallthrough arm is a
    // belt-and-braces shape check. (S7 resolved — Task 1.1.)
    // Audit ref: 2026-05-29-runner-connectors-security.md [CRITICAL]
    authType: ConnectorAuthTypeENUM.WOOCOMMERCE_API_KEY,
    dtoClass: WoocommerceApiKeyCredentialsDTO,
    label: 'WooCommerce',
  },
];

/**
 * Builds the authType-keyed validation table, throwing on a duplicate authType
 * registration (mirrors buildRegistry in the materialiser registry.ts). Runs at
 * module load so a table-definition mistake fails fast, not per-request.
 */
function buildValidationTable(entries: readonly ValidationEntry[]): ReadonlyMap<ConnectorAuthTypeENUM, ValidationEntry> {
  const map = new Map<ConnectorAuthTypeENUM, ValidationEntry>();
  for (const entry of entries) {
    if (map.has(entry.authType)) {
      throw new Error(`Credential validation table: duplicate registration for '${entry.authType}'`);
    }
    map.set(entry.authType, entry);
  }
  return map;
}

const VALIDATION_TABLE = buildValidationTable([...GENERIC_VALIDATION_ENTRIES, ...ALL_VALIDATION_ENTRIES]);

@Injectable()
export class CredentialValidationService {
  constructor(
    private readonly connectorRegistry: ConnectorRegistryService,
    private readonly ssrfGuard: CredentialSsrfGuardService,
    private readonly googleOauth: GoogleOauthService,
    private readonly marketoToken: MarketoTokenService,
    private readonly paypalToken: PaypalTokenService,
    private readonly sfmcToken: SfmcTokenService,
    private readonly paylocityToken: PaylocityTokenService,
    private readonly cventToken: CventTokenService,
    private readonly coupaToken: CoupaTokenService,
  ) {}

  /** Collaborators handed to a table entry's postValidate/validate hook. */
  private get validationDeps(): ValidationDeps {
    return {
      ssrfGuard: this.ssrfGuard,
      marketoToken: this.marketoToken,
      paypalToken: this.paypalToken,
      sfmcToken: this.sfmcToken,
      paylocityToken: this.paylocityToken,
      cventToken: this.cventToken,
      coupaToken: this.coupaToken,
    };
  }

  /**
   * Validates the shape of credsJson against the per-(vendor, authType) DTO.
   * Multi-auth vendors (e.g. generic_http) dispatch by both connector.vendor
   * AND authType because the credential shape varies by mode.
   */
  async validateCredsShape(connector: Connector, authType: ConnectorAuthTypeENUM, credsJson: Record<string, unknown>): Promise<void> {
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
      await this.ssrfGuard.enforceSchemaRegisteredUrlSsrfGuard(connector.vendor, credsJson);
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

    const entry = VALIDATION_TABLE.get(authType);
    if (!entry) {
      // credsJson supplied for an auth type not yet supported for inline credential
      // entry (BEARER, BASIC_AUTH, NONE, etc.). Callers must use the secretRefId
      // link path for these vendors during the Phase 4 transition.
      throw new BadRequestException({
        message: `Inline credsJson is not yet supported for authType='${authType}'. Use the secretRefId field to link an existing SecretRef instead.`,
        code: 'CREDS_JSON_NOT_YET_SUPPORTED',
      });
    }

    if ('validate' in entry) {
      await entry.validate({ credsJson, deps: this.validationDeps });
      return;
    }

    const instance = plainToInstance(entry.dtoClass, credsJson);
    const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
    if (errors.length > 0) {
      throw new BadRequestException({
        message: `Invalid ${entry.label} credentials`,
        errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
      });
    }
    if (entry.postValidate) await entry.postValidate(instance, { credsJson, deps: this.validationDeps });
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
  async validateMetadataPatch(connector: Connector, authType: ConnectorAuthTypeENUM, schema: CredentialSchemaDTO, patch: Record<string, unknown>): Promise<void> {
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
    await this.ssrfGuard.enforceSchemaRegisteredUrlSsrfGuard(connector.vendor, patch);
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
  getCredsDTOClass(connector: Connector, authType: ConnectorAuthTypeENUM): (new () => object) | null {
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
  validateCredsViaSchema(schema: CredentialSchemaDTO, vendor: string, credsJson: Record<string, unknown>): void {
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
   * Per-mode validation for the multi-auth generic_http vendor.
   * Each mode (NONE / BEARER / BASIC / API_KEY / OAUTH2_CLIENT_CREDENTIALS)
   * has its own credential DTO in shared-dto; this method picks the right one
   * and applies class-validator decorators.
   */
  async validateGenericHttpCredsShape(authType: ConnectorAuthTypeENUM, credsJson: Record<string, unknown>): Promise<void> {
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
  splitCredsJson(connector: Connector, authType: ConnectorAuthTypeENUM, credsJson: Record<string, unknown>): { vaultJson: Record<string, unknown>; metadata: Record<string, unknown> } {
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
  splitViaSchema(schema: CredentialSchemaDTO, credsJson: Record<string, unknown>): { vaultJson: Record<string, unknown>; metadata: Record<string, unknown> } {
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
  async expandGoogleOAuth2InputToEnvelope(input: Record<string, unknown>): Promise<Record<string, unknown>> {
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
