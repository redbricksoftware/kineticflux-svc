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
  SalesforceClientCredentialsDTO,
  SendgridCredentialsDTO,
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
import { OllamaCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/ollama-credentials.dto';
import { XeroOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/xero-oauth2-credentials.dto';
import { QuickbooksOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/quickbooks-oauth2-credentials.dto';
import { LinkedinOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/linkedin-oauth2-credentials.dto';
import { ZoomOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/zoom-oauth2-credentials.dto';
import { RingcentralOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/ringcentral-oauth2-credentials.dto';
import { PinterestOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/pinterest-oauth2-credentials.dto';
import { AzureCosmosKeyCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/azure-cosmos-key-credentials.dto';
import { MongoDbConnectionStringCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/mongodb-connection-string-credentials.dto';
import { WoocommerceApiKeyCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/woocommerce-api-key-credentials.dto';
import { SugarcrmOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/sugarcrm-oauth2-credentials.dto';
import { LdapBindCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/ldap-bind-credentials.dto';
import { OneloginOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/onelogin-oauth2-credentials.dto';
import { plainToInstance } from 'class-transformer';
import { Matches, validate } from 'class-validator';
import { ConnectorRegistryService } from './connectorRegistry.service.js';
import { GoogleOauthService } from './googleOauth.service.js';
import type { FormatOnlyEntry, ValidationEntry } from '../internal/credentials/validation.types.js';
import { ALL_VALIDATION_ENTRIES } from '../internal/credentials/vendors/index.js';
import { collectRemovalErrors, isCredsFieldRemoval, isFieldEffectivelyRequired, mergeCredsPatch } from '../utils/credsRemoval.util.js';

// Single source of truth for the five generic_http auth modes. Consumed by BOTH
// validateGenericHttpCredsShape (strict per-mode validation) and getCredsDTOClass's
// generic_http branch (tolerant metadata-patch check) — pre-SVC-QUAL-005 these were
// two hand-synced switches.
export const GENERIC_HTTP_DTO_BY_AUTH_TYPE: ReadonlyMap<ConnectorAuthTypeENUM, new () => object> = new Map<ConnectorAuthTypeENUM, new () => object>([
  [ConnectorAuthTypeENUM.NONE, GenericHttpNoneCredentialsDTO],
  [ConnectorAuthTypeENUM.BEARER, GenericHttpBearerCredentialsDTO],
  [ConnectorAuthTypeENUM.BASIC, GenericHttpBasicCredentialsDTO],
  [ConnectorAuthTypeENUM.API_KEY, GenericHttpApiKeyCredentialsDTO],
  [ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS, GenericHttpOAuth2ClientCredentialsCredentialsDTO],
]);

// Format-only registry rows: authTypes that exist only on schema-registered vendors,
// so they have no strict (non-schema-path) arm — the strict path is unreachable for
// them — but DO get the tolerant format DTO on the schema create/rotate path and the
// metadata-patch path. Pre-SVC-QUAL-005 these lived only in CREDS_FORMAT_DTO_BY_AUTH_TYPE,
// so their format decorators ran at create but NOT on a metadata patch; the unified
// registry closes that gap (same DTO, same tolerant options, so nothing storable at
// create becomes un-patchable).
const FORMAT_ONLY_ENTRIES: readonly FormatOnlyEntry[] = [
  { authType: ConnectorAuthTypeENUM.TWILIO, formatDto: TwilioCredentialsDTO },
  { authType: ConnectorAuthTypeENUM.DISCORD_WEBHOOK, formatDto: DiscordWebhookCredentialsDTO },
  { authType: ConnectorAuthTypeENUM.SENDGRID_API_KEY, formatDto: SendgridCredentialsDTO },
  { authType: ConnectorAuthTypeENUM.AWS_SNS, formatDto: AwsSnsCredentialsDTO },
  // LDAP: url field uses @IsPublicUrl with ldap/ldaps protocol restriction
  { authType: ConnectorAuthTypeENUM.LDAP_BIND, formatDto: LdapBindCredentialsDTO },
  // OneLogin: subdomain field uses @Matches regex (SSRF guard at DTO layer)
  { authType: ConnectorAuthTypeENUM.ONELOGIN_OAUTH2, formatDto: OneloginOAuth2CredentialsDTO },
  { authType: ConnectorAuthTypeENUM.SUGARCRM_OAUTH2, formatDto: SugarcrmOAuth2CredentialsDTO },
  // No non-generic_http vendor row uses this authType today (generic_http never reaches
  // the schema path), so this row is currently unreachable — kept for parity with the
  // pre-unification format map.
  { authType: ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS, formatDto: GenericHttpOAuth2ClientCredentialsCredentialsDTO },
];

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
    // NOTE (SVC-QUAL-005): the pre-unification format map pointed API_KEY at
    // GenericHttpApiKeyCredentialsDTO — drift from the Bug-C commit. That DTO
    // shares zero field names with the {apiKey} shape, so the schema-path format
    // check was a silent no-op; deriving it from this row fixes it.
    authType: ConnectorAuthTypeENUM.API_KEY,
    dtoClass: ApiKeyCredentialsDTO,
    label: 'API key',
  },
  { authType: ConnectorAuthTypeENUM.AZURE_BLOB_KEY, dtoClass: AzureBlobCredentialsDTO, label: 'Azure Blob' },
  { authType: ConnectorAuthTypeENUM.SALESFORCE_CLIENT_CREDENTIALS, dtoClass: SalesforceClientCredentialsDTO, label: 'Salesforce' },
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
  {
    authType: ConnectorAuthTypeENUM.KAFKA_SASL,
    dtoClass: KafkaSaslCredentialsDTO,
    label: 'Kafka SASL',
    // The DTO declares ssl as @IsBoolean() but the kafka schema declares ssl as a
    // `select` field, and validateCredsViaSchema requires select values to be strings —
    // the DTO can never pass on the schema path when ssl is present. brokers/host safety
    // is covered by the SSRF guard at egress (resolveCredentialsEnvelope →
    // CredentialSsrfGuardService; CONNSAVE-SSRF).
    formatDto: null,
  },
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
    // (the schema path early-returns above). The connectionString SSRF guard runs at egress
    // (resolveCredentialsEnvelope → CredentialSsrfGuardService; CONNSAVE-SSRF) + the runner's
    // makeMongoClient. See docs/security-audit/2026-05-31-connector-ssrf-completeness-findings.md.
    authType: ConnectorAuthTypeENUM.MONGODB_CONNECTION_STRING,
    dtoClass: MongoDbConnectionStringCredentialsDTO,
    label: 'MongoDB',
  },
  {
    // WooCommerce credential — storeUrl (metadata, text-typed) + consumerKey (Vault) + consumerSecret (Vault).
    // Validates the shape via WoocommerceApiKeyCredentialsDTO.
    // SSRF on storeUrl runs at egress (resolveCredentialsEnvelope →
    // CredentialSsrfGuardService; CONNSAVE-SSRF) — woocommerce has a registered
    // schema, so this non-schema fallthrough arm is a belt-and-braces shape
    // check. (S7 resolved — Task 1.1.)
    // Audit ref: 2026-05-29-runner-connectors-security.md [CRITICAL]
    authType: ConnectorAuthTypeENUM.WOOCOMMERCE_API_KEY,
    dtoClass: WoocommerceApiKeyCredentialsDTO,
    label: 'WooCommerce',
  },
];

/**
 * Builds BOTH derived lookups from the single registry (SVC-QUAL-005):
 *   - `validationTable`: authType → strict arm for the non-schema path
 *     (byte-parity with the pre-unification VALIDATION_TABLE);
 *   - `formatDtoByAuthType`: authType → tolerant format DTO shared by the
 *     schema-registered create/rotate path AND the metadata-patch path.
 *     Boilerplate rows contribute their dtoClass unless `formatDto` overrides
 *     (null = opted out); format-only rows contribute their formatDto.
 * Throws on ANY duplicate authType across strict and format-only rows (mirrors
 * buildRegistry in the materialiser registry.ts). Runs at module load so a
 * table-definition mistake fails fast, not per-request.
 */
export function buildCredentialValidationRegistry(
  entries: readonly ValidationEntry[],
  formatOnlyEntries: readonly FormatOnlyEntry[],
): {
  validationTable: ReadonlyMap<ConnectorAuthTypeENUM, ValidationEntry>;
  formatDtoByAuthType: ReadonlyMap<ConnectorAuthTypeENUM, new () => object>;
} {
  const validationTable = new Map<ConnectorAuthTypeENUM, ValidationEntry>();
  const formatDtoByAuthType = new Map<ConnectorAuthTypeENUM, new () => object>();
  for (const entry of entries) {
    if (validationTable.has(entry.authType)) {
      throw new Error(`Credential validation table: duplicate registration for '${entry.authType}'`);
    }
    validationTable.set(entry.authType, entry);
    // formatDto defaults to the strict arm's dtoClass; `null` opts the authType out.
    const formatDto = entry.formatDto === undefined ? entry.dtoClass : entry.formatDto;
    if (formatDto) formatDtoByAuthType.set(entry.authType, formatDto);
  }
  for (const entry of formatOnlyEntries) {
    if (validationTable.has(entry.authType) || formatDtoByAuthType.has(entry.authType)) {
      throw new Error(`Credential validation table: duplicate registration for '${entry.authType}'`);
    }
    formatDtoByAuthType.set(entry.authType, entry.formatDto);
  }
  return { validationTable, formatDtoByAuthType };
}

const REGISTRY = buildCredentialValidationRegistry([...GENERIC_VALIDATION_ENTRIES, ...ALL_VALIDATION_ENTRIES], FORMAT_ONLY_ENTRIES);
/** Strict arms for the non-schema path. Exported for the SVC-QUAL-005 parity spec. */
export const VALIDATION_TABLE = REGISTRY.validationTable;
/**
 * authType → credential DTO that carries field-FORMAT decorators (@Matches / @IsPublicUrl).
 * The schema-registered validation path enforces presence/type via validateCredsViaSchema
 * but otherwise bypasses the DTOs; this map re-applies the authoritative FORMAT rules
 * tolerantly (skipMissingProperties) on the schema create/rotate path, and getCredsDTOClass
 * serves the same map to the metadata-patch path — one registry, no drift.
 */
export const FORMAT_DTO_BY_AUTH_TYPE = REGISTRY.formatDtoByAuthType;

/** Slack and Telegram both have a `botToken`, each in a form of its own (runner-132-02). `123456:ABC-DEF…`, see https://core.telegram.org/bots/api. */
class TelegramBotTokenCredentialsDTO {
  @Matches(/^\d+:[A-Za-z0-9_-]+$/, { message: 'botToken must be the token that @BotFather gave you, such as 123456:ABC-DEF' })
  botToken!: string;
}

@Injectable()
export class CredentialValidationService {
  constructor(
    private readonly connectorRegistry: ConnectorRegistryService,
    private readonly googleOauth: GoogleOauthService,
  ) {}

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

    // SAVE-TIME VALIDATION IS SHAPE/FORMAT-ONLY BY DESIGN (CONNSAVE-SSRF — "Save
    // persists shape-valid config"). This method checks presence/type/format and
    // never makes a network call. LIVE credential verification (minting a probe
    // token, opening a socket) happens ONLY at Test-Connection:
    // `ConnectorInstanceService.testInstance` → `ConnectorRegistryService.validateAndRun`
    // → the vendor's test adapter. Egress is separately guarded at resolve time
    // (`resolveCredentialsEnvelope` → `CredentialSsrfGuardService`). Do not add
    // save-time vendor API calls here — the ValidationEntry type intentionally
    // carries no live-verification hook (see validation.types.ts).
    //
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
      // Field-FORMAT validation (@Matches / @IsPublicUrl) using the authType's DTO.
      // Tolerant options: validateCredsViaSchema already owns presence/required/unknown-field
      // and requiredWhen; this layer adds FORMAT on present, declared fields only.
      // skipMissingProperties tolerates vendor-divergent missing fields; forbidNonWhitelisted:false
      // tolerates legitimate metadata fields the DTO doesn't declare.
      const FormatDto = this.getCredsDTOClass(connector, authType);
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

    // Strict (non-schema) arm — legacy path. Every shipping non-generic_http vendor
    // is schema-registered, so control returns on the schema branch above and never
    // reaches here today; the arm survives for a hypothetical future schemaless vendor
    // that carries a VALIDATION_TABLE row. It is SHAPE-ONLY: `splitCredsJson` mirrors
    // this same gate (a validated payload can always be split — see splitCredsJson).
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

    const instance = plainToInstance(entry.dtoClass, credsJson);
    const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
    if (errors.length > 0) {
      throw new BadRequestException({
        message: `Invalid ${entry.label} credentials`,
        errors: errors.map((e) => ({ property: e.property, constraints: e.constraints })),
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
   *   2. A value of `''` or `null` is a REMOVAL (`isCredsFieldRemoval`), not a
   *      value: it asks for the stored field to be cleared, and the caller's
   *      merge deletes the key. It is accepted only for a field that is not
   *      (conditionally) required once the patch is applied, and it skips both
   *      checks below — a removal has no primitive kind and no format.
   *   3. Every other value must match the declared schema field type's
   *      primitive kind (string for text/url/password/pem/select; number for
   *      number).
   *   4. Each present field must satisfy the per-vendor DTO's class-validator
   *      decorators (`@Matches`, `@IsUrl`, `@Length`, etc.). The DTO sees the
   *      patch merged onto `currentCreds`, because a rule may depend on another
   *      field (S3's accessKeyId floor depends on `endpoint`), but only errors on
   *      patched keys are reported. `skipMissingProperties` tolerates the vault
   *      fields, which are absent from both.
   *
   * `currentCreds` is the field-set the patch overlays (the instance's stored
   * metadata on the fast path). Rules 2 and 4 need it: whether a field may be
   * cleared, or which format it must have, can depend on a field the patch
   * itself usually doesn't carry.
   *
   * Address CLASS (private/loopback/metadata) is deliberately NOT checked here:
   * the SSRF guard runs at egress (resolveCredentialsEnvelope →
   * CredentialSsrfGuardService; CONNSAVE-SSRF), so a patch that repoints a host
   * saves fine and is blocked when the connection is actually made.
   *
   * Caller has already ensured `patchTouchesSecretsOrDiscriminator === false`,
   * so the patch contains only metadata-classified non-discriminator fields by
   * construction.
   */
  async validateMetadataPatch(connector: Connector, authType: ConnectorAuthTypeENUM, schema: CredentialSchemaDTO, patch: Record<string, unknown>, currentCreds: Record<string, unknown>): Promise<void> {
    const fieldByKey = new Map(schema.fields.map((f) => [f.key, f]));
    // Removals that the schema does not permit (a still-required field).
    // Collected first so they report alongside the unknown-key / type rows.
    const errors: Array<{ property: string; constraints: Record<string, string> }> = collectRemovalErrors(schema, currentCreds, patch);
    for (const [key, value] of Object.entries(patch)) {
      const field = fieldByKey.get(key);
      if (!field) {
        errors.push({
          property: key,
          constraints: { unknown: `'${key}' is not a declared credential field for vendor '${schema.vendor}'` },
        });
        continue;
      }
      // A removal carries no value to type-check — `''` is not a string-typed
      // value here, it is the absence of one, and requiring it to match the
      // field's primitive kind is what left `number` fields unclearable.
      if (isCredsFieldRemoval(value)) continue;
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
    // against the merged field-set. `skipMissingProperties: true` is load-bearing
    // — the vault fields are not here, and must not fail as missing. Errors on
    // stored fields the patch does not touch are dropped: a value saved under an
    // older rule must not block an unrelated edit.
    //
    // `whitelist: true` is set WITHOUT `forbidNonWhitelisted: true` because
    // the schema-driven unknown-key block above already rejects extra keys;
    // adding the class-validator gate here would double-report on a typo.
    //
    // The merge deletes removed keys before this pass: they are asking for the field
    // to be gone, and every format decorator (@Matches, @IsPublicUrl, @Length)
    // would reject `''`/`null` as a malformed value.
    const DtoClass = this.getCredsDTOClass(connector, authType);
    if (DtoClass) {
      const instance = plainToInstance(DtoClass, mergeCredsPatch(currentCreds, patch));
      const mergedErrors = await validate(instance, {
        whitelist: true,
        skipMissingProperties: true,
      });
      const dtoErrors = mergedErrors.filter((e) => Object.hasOwn(patch, e.property));
      if (dtoErrors.length > 0) {
        throw new BadRequestException({
          message: 'Invalid credsJsonPatch',
          errors: dtoErrors.map((e) => ({ property: e.property, constraints: e.constraints })),
        });
      }
    }
  }

  /**
   * The removal half of `validateMetadataPatch`, on its own, for the vaultless
   * NONE-mode merge arm (generic_http NONE / OLLAMA_CONNECTION).
   *
   * That arm deliberately runs no shape validation — it predates the
   * schema-driven fast path and merges the patch straight onto metadata. It
   * still has to honour the removal contract, though: without this, `''` on
   * Ollama's required `baseUrl` would "save" an instance whose only credential
   * is now empty. Scoped to removals so the arm's existing tolerance for
   * everything else is unchanged.
   */
  assertRemovalsAllowed(schema: CredentialSchemaDTO, currentCreds: Record<string, unknown>, patch: Record<string, unknown>): void {
    const errors = collectRemovalErrors(schema, currentCreds, patch);
    if (errors.length > 0) {
      throw new BadRequestException({ message: 'Invalid credsJsonPatch', errors });
    }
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
    if (connector.vendor === 'telegram' && authType === ConnectorAuthTypeENUM.BOT_TOKEN) return TelegramBotTokenCredentialsDTO;
    if (connector.vendor === 'generic_http') {
      return GENERIC_HTTP_DTO_BY_AUTH_TYPE.get(authType) ?? null;
    }
    return FORMAT_DTO_BY_AUTH_TYPE.get(authType) ?? null;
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
      // went unenforced even when authMode demanded it. The evaluator is shared with
      // the removal gate so a field the patch path says is clearable is never one this
      // path says is required.
      const isRequired = isFieldEffectivelyRequired(field, credsJson);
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

    const DtoClass = GENERIC_HTTP_DTO_BY_AUTH_TYPE.get(authType);
    if (!DtoClass) {
      throw new BadRequestException({
        message: `generic_http does not support authType='${authType}'`,
        code: 'GENERIC_HTTP_AUTHTYPE_NOT_SUPPORTED',
      });
    }
    // The DTO of NONE has no decorators, and class-validator refuses such a class.
    if (authType === ConnectorAuthTypeENUM.NONE) {
      const extra = Object.keys(credsJson);
      if (extra.length > 0) {
        throw new BadRequestException({
          message: 'Invalid generic_http credentials',
          errors: extra.map((property) => ({ property, constraints: { whitelistValidation: `property ${property} should not exist` } })),
        });
      }
      return;
    }
    await throwInvalid(DtoClass);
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

    // Schemaless (non-generic_http) vendor. This branch is kept CONSISTENT with
    // validateCredsShape's non-schema gate — both key off VALIDATION_TABLE — so that
    // any payload validateCredsShape ACCEPTS can always be split, and any authType it
    // REJECTS is rejected here with the SAME error (previously this threw a divergent
    // 'unsupported authType', so a payload validateCredsShape accepted then died here).
    // Every shipping non-generic_http vendor is schema-registered, so control returns on
    // the schema branch above and never reaches here today; this exists only for a
    // hypothetical future schemaless vendor carrying a VALIDATION_TABLE row.
    if (!VALIDATION_TABLE.has(authType)) {
      throw new BadRequestException({
        message: `Inline credsJson is not yet supported for authType='${authType}'. Use the secretRefId field to link an existing SecretRef instead.`,
        code: 'CREDS_JSON_NOT_YET_SUPPORTED',
      });
    }
    // No runner schema to classify vault vs metadata by → route every non-empty field to
    // Vault. Conservative by design: an unclassifiable credential field is treated as
    // sensitive and never surfaced in the (non-secret) metadata column. Empty values are
    // stored ABSENT, matching splitViaSchema's removal invariant.
    const vaultJson: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(credsJson)) {
      if (isCredsFieldRemoval(value)) continue;
      vaultJson[key] = value;
    }
    return { vaultJson, metadata: {} };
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
   *
   * An empty value is stored as ABSENT, never as `''`. This is the same
   * invariant the credsJsonPatch removal contract enforces, applied at the
   * other door: `validateCredsViaSchema` reads `''` as "not provided" for
   * required-ness and then skips its type check, so before this a full
   * credsJson carrying `{ db: '' }` sailed through into a number-typed
   * metadata slot — and `materialiseRedisConnection` does
   * `parseInt(String(db))`, so the instance threw "db must be a number
   * between 0 and 15" on every subsequent run. A required field never reaches
   * here empty: validateCredsShape rejects it first.
   */
  splitViaSchema(schema: CredentialSchemaDTO, credsJson: Record<string, unknown>): { vaultJson: Record<string, unknown>; metadata: Record<string, unknown> } {
    const knownKeys = new Set(schema.fields.map((f) => f.key));
    const schemaFields: Record<string, unknown> = {};
    const extraFields: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(credsJson)) {
      if (isCredsFieldRemoval(value)) continue;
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
