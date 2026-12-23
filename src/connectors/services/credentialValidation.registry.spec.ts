/**
 * Parity spec for the unified credential authType→DTO registry (SVC-QUAL-005 / svc-13-F3).
 *
 * Pre-unification, three hand-synced structures mapped authType→DTO:
 *   1. CREDS_FORMAT_DTO_BY_AUTH_TYPE (schema-path format re-application),
 *   2. the VALIDATION_TABLE (strict non-schema path),
 *   3. the getCredsDTOClass switch (metadata-patch fast path) + a generic_http
 *      sub-switch duplicating validateGenericHttpCredsShape.
 * They had already drifted (API_KEY mapped to GenericHttpApiKeyCredentialsDTO in #1 —
 * a silent no-op since that DTO shares no field names with the {apiKey} shape).
 *
 * This spec freezes the post-unification inventory so any future edit to one role
 * is visible against the single source of truth. Documented behavior deltas from
 * the unification are annotated inline; everything else is byte-parity.
 */
import {
  AdpMTLSOAuth2CredentialsDTO,
  ApiKeyCredentialsDTO,
  AwsSnsCredentialsDTO,
  AzureBlobCredentialsDTO,
  Connector,
  ConnectorAuthTypeENUM,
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
import { PostgresCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/postgres-credentials.dto';
import { MysqlCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/mysql-credentials.dto';
import { MssqlCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/mssql-credentials.dto';
import { PaypalOAuth2CredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/paypal-oauth2-credentials.dto';
import { RedisConnectionCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/redis-connection-credentials.dto';
import { RabbitMqUserpassCredentialsDTO } from '@kineticflux/shared-dto/connectors/credentials/rabbitmq-userpass-credentials.dto';
import { ConnectorRegistryService } from './connectorRegistry.service.js';
import { CredentialSsrfGuardService } from './credentialSsrfGuard.service.js';
import { CredentialValidationService, FORMAT_DTO_BY_AUTH_TYPE, GENERIC_HTTP_DTO_BY_AUTH_TYPE, VALIDATION_TABLE, buildCredentialValidationRegistry } from './credentialValidation.service.js';
import type { FormatOnlyEntry, ValidationEntry } from '../internal/credentials/validation.types.js';

type Ctor = new () => object;
const AT = ConnectorAuthTypeENUM;

/**
 * Frozen strict-table inventory: [authType, dtoClass, label].
 * Byte-parity with the pre-unification VALIDATION_TABLE — the strict (non-schema)
 * path's coverage and error labels must not change as a side effect of SVC-QUAL-005.
 *
 * Save-time validation is SHAPE/FORMAT-ONLY (CONNSAVE-SSRF): no strict arm carries a
 * live-verification hook. The token vendors' former `postValidate` (test-token mint)
 * was dead-on-arrival — those vendors are schema-registered, so validateCredsShape
 * returns on its schema branch before the strict arm runs — and was removed; live
 * verification happens at Test-Connection (see the `no live-verification hook` test).
 */
const STRICT_ROWS: ReadonlyArray<[ConnectorAuthTypeENUM, Ctor, string]> = [
  // GENERIC_VALIDATION_ENTRIES (central boilerplate)
  [AT.S3_ACCESS_KEY, S3CredentialsDTO, 'S3'],
  [AT.BOT_TOKEN, SlackBotTokenCredentialsDTO, 'Slack'],
  [AT.MTLS_OAUTH2, AdpMTLSOAuth2CredentialsDTO, 'ADP'],
  [AT.API_KEY, ApiKeyCredentialsDTO, 'API key'],
  [AT.AZURE_BLOB_KEY, AzureBlobCredentialsDTO, 'Azure Blob'],
  [AT.SALESFORCE_CLIENT_CREDENTIALS, SalesforceClientCredentialsDTO, 'Salesforce'],
  [AT.GOOGLE_OAUTH2, GoogleOAuth2CredentialsInputDTO, 'Google'],
  [AT.GOOGLE_SERVICE_ACCOUNT, GoogleServiceAccountCredentialsDTO, 'Google Service Account'],
  [AT.ZENDESK_API_TOKEN, ZendeskApiTokenCredentialsDTO, 'Zendesk'],
  [AT.ZENDESK_OAUTH2, ZendeskOAuth2CredentialsDTO, 'Zendesk OAuth2'],
  [AT.GITHUB_PAT, GitHubPatCredentialsDTO, 'GitHub PAT'],
  [AT.GITHUB_APP, GitHubAppCredentialsDTO, 'GitHub App'],
  [AT.MICROSOFT_OAUTH2, MicrosoftOAuth2CredentialsDTO, 'Microsoft 365'],
  [AT.SNOWFLAKE_KEYPAIR, SnowflakeKeypairCredentialsDTO, 'Snowflake key-pair'],
  [AT.SNOWFLAKE_PASSWORD, SnowflakePasswordCredentialsDTO, 'Snowflake password'],
  [AT.DATABRICKS_PAT, DatabricksPatCredentialsDTO, 'Databricks PAT'],
  [AT.AWS_ACCESS_KEY, AwsAccessKeyCredentialsDTO, 'AWS SQS'],
  [AT.KAFKA_SASL, KafkaSaslCredentialsDTO, 'Kafka SASL'],
  [AT.AIRTABLE_PAT, AirtablePatCredentialsDTO, 'Airtable'],
  [AT.AIRTABLE_OAUTH2, AirtableOAuth2CredentialsDTO, 'Airtable OAuth2'],
  [AT.NOTION_INTERNAL, NotionInternalCredentialsDTO, 'Notion'],
  [AT.NOTION_OAUTH2, NotionOAuth2CredentialsDTO, 'Notion OAuth2'],
  [AT.INTERCOM_ACCESS_TOKEN, IntercomAccessTokenCredentialsDTO, 'Intercom'],
  [AT.INTERCOM_OAUTH2, IntercomOAuth2CredentialsDTO, 'Intercom OAuth2'],
  [AT.SHOPIFY_ACCESS_TOKEN, ShopifyAccessTokenCredentialsDTO, 'Shopify'],
  [AT.SHOPIFY_OAUTH2, ShopifyOAuth2CredentialsDTO, 'Shopify OAuth2'],
  [AT.JIRA_API_TOKEN, JiraApiTokenCredentialsDTO, 'Jira'],
  [AT.JIRA_OAUTH2, JiraOAuth2CredentialsDTO, 'Jira OAuth2'],
  [AT.XERO_OAUTH2, XeroOAuth2CredentialsDTO, 'Xero OAuth2'],
  [AT.QUICKBOOKS_OAUTH2, QuickbooksOAuth2CredentialsDTO, 'QuickBooks Online OAuth2'],
  [AT.LINKEDIN_OAUTH2, LinkedinOAuth2CredentialsDTO, 'LinkedIn OAuth2'],
  [AT.ZOOM_OAUTH2, ZoomOAuth2CredentialsDTO, 'Zoom OAuth2'],
  [AT.LINEAR_API_KEY, LinearApiKeyCredentialsDTO, 'Linear'],
  [AT.LINEAR_OAUTH2, LinearOAuth2CredentialsDTO, 'Linear OAuth2'],
  [AT.OLLAMA_CONNECTION, OllamaCredentialsDTO, 'Ollama'],
  [AT.RINGCENTRAL_OAUTH2, RingcentralOAuth2CredentialsDTO, 'RingCentral OAuth2'],
  [AT.PINTEREST_OAUTH2, PinterestOAuth2CredentialsDTO, 'Pinterest OAuth2'],
  [AT.AZURE_COSMOS_KEY, AzureCosmosKeyCredentialsDTO, 'Azure Cosmos DB'],
  [AT.MONGODB_CONNECTION_STRING, MongoDbConnectionStringCredentialsDTO, 'MongoDB'],
  [AT.WOOCOMMERCE_API_KEY, WoocommerceApiKeyCredentialsDTO, 'WooCommerce'],
  // Vendor-file entries (ALL_VALIDATION_ENTRIES). None carry a live-verification hook:
  // the six host-bearing arms lost their SSRF postValidate in CONNSAVE-SSRF (the guard now
  // runs at egress — resolveCredentialsEnvelope → CredentialSsrfGuardService), and the six
  // token-minting arms lost their dead-on-arrival test-token postValidate (live verification
  // moved to Test-Connection: ConnectorInstanceService.testInstance → validateAndRun).
  [AT.SFTP, SftpCredentialsDTO, 'SFTP'],
  [AT.POSTGRES_USERPASS, PostgresCredentialsDTO, 'Postgres'],
  [AT.MYSQL_USERPASS, MysqlCredentialsDTO, 'MySQL'],
  [AT.MSSQL_USERPASS, MssqlCredentialsDTO, 'MSSQL'],
  [AT.REDIS_CONNECTION, RedisConnectionCredentialsDTO, 'Redis connection'],
  [AT.RABBITMQ_USERPASS, RabbitMqUserpassCredentialsDTO, 'RabbitMQ'],
  [AT.MARKETO_OAUTH2, MarketoOAuth2CredentialsDTO, 'Marketo'],
  [AT.PAYPAL_OAUTH2, PaypalOAuth2CredentialsDTO, 'PayPal'],
  [AT.SFMC_OAUTH2, SfmcOAuth2CredentialsDTO, 'SFMC'],
  [AT.PAYLOCITY_OAUTH2, PaylocityOAuth2CredentialsDTO, 'Paylocity'],
  [AT.CVENT_OAUTH2, CventOAuth2CredentialsDTO, 'Cvent'],
  [AT.COUPA_OAUTH2, CoupaOAuth2CredentialsDTO, 'Coupa'],
];

/**
 * authTypes whose DTO carries a decorator the runner schema contract can never
 * satisfy (ssl is @IsBoolean() in the DTO but `select` in the schema, and
 * validateCredsViaSchema requires select values to be strings). They are
 * excluded from the format role. REDIS/RABBITMQ were in the pre-unification
 * patch switch — a documented fix: any metadata patch touching `ssl` was
 * impossible. Host/port safety is retained by the SSRF guard at egress
 * (resolveCredentialsEnvelope → CredentialSsrfGuardService; CONNSAVE-SSRF) plus
 * the schema type gate.
 */
const FORMAT_OPT_OUTS: ReadonlySet<ConnectorAuthTypeENUM> = new Set([AT.KAFKA_SASL, AT.REDIS_CONNECTION, AT.RABBITMQ_USERPASS]);

/**
 * Format-only rows: authTypes that exist only on schema-registered vendors, so
 * they have no strict arm (the strict path is unreachable for them) but DO get
 * the tolerant format DTO on the schema create/rotate path and the metadata-patch
 * path.
 */
const FORMAT_ONLY_ROWS: ReadonlyArray<[ConnectorAuthTypeENUM, Ctor]> = [
  [AT.TWILIO, TwilioCredentialsDTO],
  [AT.DISCORD_WEBHOOK, DiscordWebhookCredentialsDTO],
  [AT.SENDGRID_API_KEY, SendgridCredentialsDTO],
  [AT.AWS_SNS, AwsSnsCredentialsDTO],
  [AT.LDAP_BIND, LdapBindCredentialsDTO],
  [AT.ONELOGIN_OAUTH2, OneloginOAuth2CredentialsDTO],
  [AT.SUGARCRM_OAUTH2, SugarcrmOAuth2CredentialsDTO],
  [AT.OAUTH2_CLIENT_CREDENTIALS, GenericHttpOAuth2ClientCredentialsCredentialsDTO],
];

/** The complete expected format map = (strict rows minus opt-outs) ∪ format-only rows. */
const EXPECTED_FORMAT_MAP = new Map<ConnectorAuthTypeENUM, Ctor>([...STRICT_ROWS.filter(([at]) => !FORMAT_OPT_OUTS.has(at)).map(([at, dto]) => [at, dto] as const), ...FORMAT_ONLY_ROWS]);

const GENERIC_HTTP_ROWS: ReadonlyArray<[ConnectorAuthTypeENUM, Ctor]> = [
  [AT.NONE, GenericHttpNoneCredentialsDTO],
  [AT.BEARER, GenericHttpBearerCredentialsDTO],
  [AT.BASIC, GenericHttpBasicCredentialsDTO],
  [AT.API_KEY, GenericHttpApiKeyCredentialsDTO],
  [AT.OAUTH2_CLIENT_CREDENTIALS, GenericHttpOAuth2ClientCredentialsCredentialsDTO],
];

describe('credential validation registry (SVC-QUAL-005 parity)', () => {
  describe('strict VALIDATION_TABLE (non-schema path) — byte-parity with pre-unification', () => {
    it('has exactly the frozen row set', () => {
      expect([...VALIDATION_TABLE.keys()].sort()).toEqual(STRICT_ROWS.map(([at]) => at).sort());
    });

    it.each(STRICT_ROWS)('%s → dtoClass/label preserved', (authType, dto, label) => {
      const entry = VALIDATION_TABLE.get(authType);
      expect(entry).toBeDefined();
      if (!entry || !('dtoClass' in entry)) throw new Error(`expected boilerplate arm for ${authType}`);
      expect(entry.dtoClass).toBe(dto);
      expect(entry.label).toBe(label);
    });

    // Save-time validation is SHAPE/FORMAT-ONLY (CONNSAVE-SSRF). No strict arm may carry a
    // live-verification hook: `postValidate`/`validate` on a schema-registered vendor is
    // dead-on-arrival (validateCredsShape returns on its schema branch first). Live
    // verification runs at Test-Connection. This is a runtime guard against re-introducing
    // the trap — the ValidationEntry type also structurally forbids these keys.
    it.each(STRICT_ROWS)('%s carries no live-verification hook (save-time is format-only)', (authType) => {
      const entry = VALIDATION_TABLE.get(authType);
      expect(entry).toBeDefined();
      expect(entry && 'postValidate' in entry).toBe(false);
      expect(entry && 'validate' in entry).toBe(false);
    });
  });

  describe('FORMAT_DTO_BY_AUTH_TYPE (schema-path create/rotate + metadata-patch)', () => {
    it('matches the verified post-unification inventory exactly', () => {
      const actual = new Map(FORMAT_DTO_BY_AUTH_TYPE);
      const missing = [...EXPECTED_FORMAT_MAP.keys()].filter((at) => !actual.has(at));
      const extra = [...actual.keys()].filter((at) => !EXPECTED_FORMAT_MAP.has(at));
      expect({ missing, extra }).toEqual({ missing: [], extra: [] });
      for (const [at, dto] of EXPECTED_FORMAT_MAP) {
        expect(actual.get(at)).toBe(dto);
      }
    });

    it('maps API_KEY to ApiKeyCredentialsDTO (the pre-unification GenericHttpApiKeyCredentialsDTO entry was drift: zero shared field names → silent no-op)', () => {
      expect(FORMAT_DTO_BY_AUTH_TYPE.get(AT.API_KEY)).toBe(ApiKeyCredentialsDTO);
    });

    it('excludes the ssl-@IsBoolean-vs-select conflicted authTypes', () => {
      for (const at of FORMAT_OPT_OUTS) {
        expect(FORMAT_DTO_BY_AUTH_TYPE.has(at)).toBe(false);
      }
    });
  });

  describe('a Telegram bot token is not a Slack one (seen in the check of svc-994)', () => {
    const service = new CredentialValidationService(new ConnectorRegistryService(new CredentialSsrfGuardService()), {} as never);
    const connector = (vendor: string) => ({ vendor }) as Connector;

    it('is accepted for Telegram, and what looks like one is refused for Slack', async () => {
      const creds = { botToken: '123456789:AAF-abcdefghijklmnopqrstuvwxyz012345' };
      await expect(service.validateCredsShape(connector('telegram'), AT.BOT_TOKEN, creds)).resolves.toBeUndefined();
      await expect(service.validateCredsShape(connector('telegram'), AT.BOT_TOKEN, {})).rejects.toThrow("Invalid credentials for 'telegram'");
      await expect(service.validateCredsShape(connector('slack'), AT.BOT_TOKEN, creds)).rejects.toThrow("Invalid credentials for 'slack'");
      await expect(service.validateCredsShape(connector('telegram'), AT.BOT_TOKEN, { botToken: 'xoxb-1-2-abc' })).rejects.toThrow("Invalid credentials for 'telegram'");
    });
  });

  describe('getCredsDTOClass consumes the same registry (no third structure to drift)', () => {
    const service = new CredentialValidationService({} as never, {} as never);

    it.each(Object.values(ConnectorAuthTypeENUM))('non-generic vendor: %s resolves via FORMAT_DTO_BY_AUTH_TYPE', (authType) => {
      const connector = { vendor: authType === AT.BOT_TOKEN ? 'slack' : 'some_vendor' } as Connector;
      expect(service.getCredsDTOClass(connector, authType)).toBe(FORMAT_DTO_BY_AUTH_TYPE.get(authType) ?? null);
    });

    it.each(Object.values(ConnectorAuthTypeENUM))('generic_http vendor: %s resolves via GENERIC_HTTP_DTO_BY_AUTH_TYPE', (authType) => {
      const connector = { vendor: 'generic_http' } as Connector;
      expect(service.getCredsDTOClass(connector, authType)).toBe(GENERIC_HTTP_DTO_BY_AUTH_TYPE.get(authType) ?? null);
    });
  });

  describe('GENERIC_HTTP_DTO_BY_AUTH_TYPE (shared by validateGenericHttpCredsShape + getCredsDTOClass)', () => {
    it('has exactly the five generic_http modes', () => {
      expect(new Map(GENERIC_HTTP_DTO_BY_AUTH_TYPE)).toEqual(new Map(GENERIC_HTTP_ROWS));
    });
  });

  describe('buildCredentialValidationRegistry invariants', () => {
    const row = (authType: ConnectorAuthTypeENUM): ValidationEntry => ({ authType, dtoClass: ApiKeyCredentialsDTO, label: 'x' });
    const formatOnly = (authType: ConnectorAuthTypeENUM): FormatOnlyEntry => ({ authType, formatDto: ApiKeyCredentialsDTO });

    it('throws on duplicate strict registration', () => {
      expect(() => buildCredentialValidationRegistry([row(AT.SFTP), row(AT.SFTP)], [])).toThrow(/duplicate/i);
    });

    it('throws when a format-only row collides with a strict row', () => {
      expect(() => buildCredentialValidationRegistry([row(AT.SFTP)], [formatOnly(AT.SFTP)])).toThrow(/duplicate/i);
    });

    it('throws on duplicate format-only registration', () => {
      expect(() => buildCredentialValidationRegistry([], [formatOnly(AT.TWILIO), formatOnly(AT.TWILIO)])).toThrow(/duplicate/i);
    });

    it('formatDto defaults to dtoClass for boilerplate rows and can be opted out with null', () => {
      const { formatDtoByAuthType } = buildCredentialValidationRegistry([row(AT.SFTP), { authType: AT.KAFKA_SASL, dtoClass: KafkaSaslCredentialsDTO, label: 'k', formatDto: null }], []);
      expect(formatDtoByAuthType.get(AT.SFTP)).toBe(ApiKeyCredentialsDTO);
      expect(formatDtoByAuthType.has(AT.KAFKA_SASL)).toBe(false);
    });
  });
});
