import { BadRequestException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ConnectorAuthTypeENUM, ConnectorInstance, CredentialSchemaDTO, FlowRun, SecretRef } from '@kineticflux/shared-dto';
import { VaultClient } from '../../secretRefs/services/vault.client.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { isTransientMintError } from './mintErrorClassifier.js';
import { isVaultField } from '../utils/vaultField.util.js';
import { ConnectorRegistryService } from '../services/connectorRegistry.service.js';
import { MarketoTokenService } from '../services/marketoToken.service.js';
import { PaypalTokenService } from '../services/paypalToken.service.js';
import { SfmcTokenService } from '../services/sfmcToken.service.js';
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

/**
 * Read a string field off a ConnectorInstance.metadata record without an unsafe
 * `as string` cast. `metadata` is typed `Record<string, unknown> | null`, so the
 * value is `unknown` — this narrows it to `string | undefined`, returning
 * undefined for null metadata, a missing key, or a non-string value. Lets the
 * caller throw its own actionable error instead of trusting an `as string` that
 * would silently coerce e.g. a number to a bad URL.
 */
function readMetadataString(metadata: Record<string, unknown> | null, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Reuse a previously-refreshed Microsoft access token only when it has at
 * least this much validity left. Chosen comfortably larger than the runner's
 * connector-resolver cache TTL (15 min) so a token reused at resolve-time
 * cannot expire mid-run, while still avoiding a token round-trip + Vault write
 * on every resolve (the Q1 "expiry-aware" decision).
 */
const MICROSOFT_TOKEN_EXPIRY_SAFETY_MS = 10 * 60 * 1000;
// Same expiry-aware safety margin for BYO Google token reuse (see
// materialiseGoogleOAuth2). Kept > the runner's 15-min resolver cache TTL is
// not required here — the 401-on-expiry path re-resolves — but a 10-min margin
// keeps it consistent with the Microsoft family.
const GOOGLE_TOKEN_EXPIRY_SAFETY_MS = 10 * 60 * 1000;

/**
 * Pull a required string field out of the merged metadata + vault view. If
 * the value is absent or empty, throw `BadRequestException` naming both the
 * field key and the expected storage location ('metadata' vs 'vault secret').
 * Location is DERIVED from the schema's field `type` so new vendors do NOT
 * need a hand-coded location map — the schema is the single source of truth.
 *
 * If the field key isn't found in the schema at all (regression / drift),
 * the location falls back to the generic 'credsJson' so the error is still
 * actionable.
 */
function requireFieldFromMerged(connectorInstanceId: string, schema: CredentialSchemaDTO, merged: Record<string, unknown>, key: string): string {
  const value = merged[key];
  if (typeof value !== 'string' || value.trim() === '') {
    const field = schema.fields.find((f) => f.key === key);
    const location = field ? (isVaultField(field) ? 'vault secret' : 'metadata') : 'credsJson';
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId}: missing or invalid \`${key}\` on ${location}`);
  }
  return value;
}

/**
 * Shape returned for S3 connector instances. The runner stores this in a
 * per-worker-process Map keyed by `connectorInstanceId` so only one fetch
 * occurs per unique destination per process lifetime.
 *
 * Non-secret fields (region, bucket, endpoint) come from
 * `ConnectorInstance.metadata` jsonb. The secret fields
 * (accessKeyId, secretAccessKey) are decrypted from Vault via the
 * connected SecretRef.
 */
export interface ResolvedS3Credentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly region: string;
  readonly bucket: string;
  readonly endpoint?: string;
}

/**
 * Credential shape for an SFTP ConnectorInstance. Mirrors
 * `SftpCredentialsDTO` from shared-dto — the entire JSON object is stored
 * in Vault by the existing svc machinery and returned verbatim, with
 * shape validation applied below.
 */
export interface ResolvedSftpCredentials {
  readonly host: string;
  readonly port?: number;
  readonly username: string;
  readonly hostKeyFingerprint: string | null;
  readonly authMode: 'password' | 'ssh_key' | 'ssh_key_with_passphrase';
  readonly password?: string;
  readonly privateKey?: string;
  readonly passphrase?: string;
}

/**
 * Credential shape for a Slack ConnectorInstance (authType=BOT_TOKEN).
 * Mirrors `SlackBotTokenCredentialsDTO` — the entire Vault payload is just
 * the bot token; no metadata.
 */
export interface ResolvedSlackCredentials {
  readonly botToken: string;
}

// ADP (authType=MTLS_OAUTH2) has NO resolved-credentials shape: its
// cert/privateKey/clientSecret must never leave svc. ADP API calls are made by
// `AdpProxyService` (svc/src/connectors/internal/adpProxy.service.ts), which
// performs the mTLS handshake + OAuth mint server-side; the runner sends a
// request *spec* and receives only the response. MTLS_OAUTH2 is therefore
// excluded from SUPPORTED_AUTH_TYPES so the resolve-credentials endpoint refuses
// it (400). (SEC-ADP — egress proxy, 2026-06-05.)

/**
 * Credential shape for a vendor ConnectorInstance whose authType is API_KEY
 * (Stripe, HubSpot, Pipedrive, Calendly, …). Vendor-specific key-format
 * validation lives in the runner's `make<Vendor>Client(apiKey)` factory, not
 * here — see ApiKeyCredentialsDTO for the create-path contract.
 */
export interface ResolvedApiKeyCredentials {
  readonly apiKey: string;
}

/**
 * Jobvite credential shape (authType=API_KEY). Both apiKey and apiSecret
 * are password-typed fields and live together in the Vault payload.
 */
export interface ResolvedJobviteCredentials {
  readonly apiKey: string;
  readonly apiSecret: string;
}

/**
 * Credential shape for a Trello ConnectorInstance (authType=API_KEY,
 * vendor='trello'). Both apiKey and token are password-typed fields and live
 * in the Vault payload. The generic materialiseApiKey arm drops token;
 * materialiseTrello reads both.
 */
export interface ResolvedTrelloCredentials {
  readonly apiKey: string;
  readonly token: string;
}

/**
 * Credential shape for a Copper ConnectorInstance (authType=API_KEY,
 * vendor='copper'). apiKey is password-typed (Vault); email is text-typed
 * (non-secret, instance.metadata). Used as X-PW-UserEmail header by runner.
 */
export interface ResolvedCopperCredentials {
  readonly apiKey: string;
  readonly email: string;
}

/**
 * Credential shape for a ConnectWise ConnectorInstance (authType=API_KEY,
 * vendor='connectwise'). clientId / publicKey / privateKey are password-typed
 * (Vault); companyId and siteUrl are text-typed (non-secret, instance.metadata).
 * siteUrl is a bare hostname (e.g. api-na.myconnectwise.net), not a full URL.
 */
export interface ResolvedConnectwiseCredentials {
  readonly clientId: string;
  readonly companyId: string;
  readonly publicKey: string;
  readonly privateKey: string;
  readonly siteUrl: string;
}

/**
 * Credential shape for a Contentful ConnectorInstance (authType=API_KEY,
 * vendor='contentful'). accessToken is password-typed (Vault); spaceId is
 * text-typed (non-secret, instance.metadata). The runner uses the accessToken
 * as a Bearer Authorization header against the Contentful Content Delivery API.
 */
export interface ResolvedContentfulCredentials {
  readonly accessToken: string;
  readonly spaceId: string;
}

/**
 * Credential shape for a Sentry ConnectorInstance (authType=API_KEY,
 * vendor='sentry'). authToken is password-typed (Vault); organization is
 * text-typed (non-secret, instance.metadata). The runner uses authToken as
 * a Bearer Authorization header; organization scopes all API calls.
 */
export interface ResolvedSentryCredentials {
  readonly authToken: string;
  readonly organization: string;
}

/**
 * Credential shape for a Splunk ConnectorInstance (authType=API_KEY,
 * vendor='splunk'). token is password-typed (Vault); baseUrl is text-typed
 * (non-secret, instance.metadata). baseUrl is a full URL incl. port
 * (e.g. https://x.splunkcloud.com:8089). SSRF-validated at svc validate time.
 */
export interface ResolvedSplunkCredentials {
  readonly token: string;
  readonly baseUrl: string;
}

/**
 * Credential shape for Zoho CRM / Books / Desk ConnectorInstances
 * (authType=API_KEY, vendor='zoho-crm'|'zoho-books'|'zoho-desk').
 *
 * `accessToken`  — short-lived bearer token minted JIT by svc via the
 *                  Self-Client refresh-token grant. Valid ~1h; cached in Redis.
 *                  The runner uses it directly — it never sees the refresh token.
 * `apiDomain`    — optional per-account Zoho API base domain returned by the
 *                  token endpoint (e.g. "https://www.zohoapis.com"). When present
 *                  the runner's client factory uses it instead of the default host.
 *
 * Additional context fields per vendor:
 *   zoho-books:  `organizationId` — Zoho Books org ID, sent as `organization_id`
 *                query param on every API call (non-secret, from metadata).
 *   zoho-desk:   `orgId`     — Zoho Desk org ID, sent as `orgId` header (non-secret).
 *                `baseUrl`   — full Desk API URL (desk.zoho.{dc}/api/v1), derived
 *                              from the closed dataCenter enum; svc builds it.
 */
export interface ResolvedZohoCredentials {
  readonly accessToken: string;
  readonly apiDomain?: string;
  /** zoho-books only */
  readonly organizationId?: string;
  /**
   * zoho-books: https://www.zohoapis.{dc}/books/v3, derived by svc from the
   *   closed dataCenter enum. Runner client uses this as the API base URL
   *   (overridden by apiDomain when present).
   * zoho-desk:  https://desk.zoho.{dc}/api/v1, derived by svc from the closed
   *   dataCenter enum.
   */
  readonly baseUrl?: string;
  /** zoho-desk only */
  readonly orgId?: string;
}

/**
 * Credential shape for an Azure Blob Storage ConnectorInstance
 * (authType=AZURE_BLOB_KEY). accountName comes from metadata; accountKey
 * comes from Vault. Mirrors ResolvedS3Credentials.
 */
export interface ResolvedAzureBlobCredentials {
  readonly accountName: string;
  readonly accountKey: string;
}

/**
 * Credential shape for an Azure Cosmos DB ConnectorInstance
 * (authType=AZURE_COSMOS_KEY). endpoint is non-sensitive and lives on
 * instance.metadata; key is the Vault-backed master key.
 * The `@azure/cosmos` SDK signs outbound requests locally using HMAC-SHA256 —
 * no JIT token mint.
 */
export interface ResolvedAzureCosmosCredentials {
  readonly endpoint: string;
  readonly key: string;
}

/**
 * Credential shape for a MongoDB ConnectorInstance
 * (authType=MONGODB_CONNECTION_STRING).
 *
 * connectionString is the full MongoDB URI (e.g.
 * `mongodb+srv://user:pass@cluster.mongodb.net/mydb`), pulled from Vault.
 * database is an optional override from instance.metadata that replaces the
 * database segment of the URI when present.
 *
 * Audit ref: 2026-05-29-runner-connectors-security.md [CRITICAL]
 */
export interface ResolvedMongoDbCredentials {
  readonly connectionString: string;
  readonly database?: string;
}

/**
 * Credential shape for a WooCommerce ConnectorInstance
 * (authType=WOOCOMMERCE_API_KEY).
 *
 * storeUrl comes from instance.metadata (text-typed, non-secret).
 * consumerKey and consumerSecret come from Vault (both password-typed).
 *
 * SSRF on storeUrl is enforced at svc validate time via
 * enforceSchemaRegisteredUrlSsrfGuard (case 'woocommerce'), every env. (S7 resolved.)
 *
 * Audit ref: 2026-05-29-runner-connectors-security.md [CRITICAL]
 */
export interface ResolvedWoocommerceCredentials {
  readonly storeUrl: string;
  readonly consumerKey: string;
  readonly consumerSecret: string;
}

/**
 * Credential shape for a Salesforce ConnectorInstance
 * (authType=SALESFORCE_USERPASS). loginUrl is non-sensitive (stitched in
 * from metadata); username/password/securityToken come from Vault.
 */
export interface ResolvedSalesforceCredentials {
  readonly loginUrl: string;
  readonly username: string;
  readonly password: string;
  readonly securityToken: string;
}

/**
 * Credential shape for a Google ConnectorInstance (authType=GOOGLE_OAUTH2).
 *
 * Single vendor covers Gmail + Drive + future Sheets/Calendar/GCS — the
 * runner picks the right client SDK based on the component, not on a
 * per-product cred type. `grantedScopes` is authoritative for the
 * `requiredScopes ⊆ grantedScopes` runtime check.
 *
 * Two shapes flow through this interface depending on how the instance was
 * created:
 *  - **platform-OAuth** (the "Connect with Google" flow): carries `refreshToken`
 *    only. The runner refreshes it with the deployment-wide
 *    GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET env vars (a platform-wide secret,
 *    never per-tenant) — see `toGoogleSdkCredentials`.
 *  - **BYO** (the JSON-paste path, user's own Google Cloud project): svc
 *    refreshes the token server-side with the user's `clientSecret` (which
 *    stays in Vault and NEVER reaches the runner) and carries only the
 *    short-lived `accessToken` + `clientId`. The runner uses the token
 *    directly; on 401/expiry the run re-resolves and svc mints a fresh one.
 *    `clientSecret` is intentionally ABSENT from this envelope (it was the
 *    4th of the auth-code/BYO secret-to-runner leaks — fixed 2026-06-02).
 */
export interface ResolvedGoogleOAuth2Credentials {
  // Platform-OAuth instances carry this; BYO instances omit it (the runner uses
  // the svc-minted accessToken instead).
  readonly refreshToken?: string;
  // BYO Google Cloud project: clientId is non-secret and forwarded so the
  // envelope is self-describing; clientSecret is NEVER forwarded.
  readonly clientId?: string;
  // BYO: the short-lived token svc minted from the user's refresh token.
  readonly accessToken?: string;
  // Stored in Vault for svc's own expiry-aware reuse; not forwarded to the
  // runner (the runner uses the token until the server rejects it, then the
  // run re-resolves). Persisted as epoch-ms number; `parseEpochMs` also
  // tolerates a string for forward/back-compat.
  readonly accessTokenExpiresAt?: number | string;
  readonly grantedScopes: ReadonlyArray<string>;
}

/**
 * Credential shape for an Ollama ConnectorInstance
 * (authType=OLLAMA_CONNECTION). Unique among supported authTypes in that
 * the only "credential" is a non-secret baseUrl stored on
 * ConnectorInstance.metadata — no Vault payload, no SecretRef. The
 * resolver short-circuits before the SecretRef lookup for this authType.
 * SSRF protection on the baseUrl is enforced at the test-credential
 * boundary in svc (see ConnectorRegistryService.ollamaTestWithSsrfGate);
 * the resolver does not re-validate the URL — it just returns whatever
 * metadata.baseUrl says.
 */
export interface ResolvedOllamaCredentials {
  readonly baseUrl: string;
}

/**
 * Twilio credentials. accountSid is the public identifier (lives on
 * instance.metadata); authToken is the Vault-backed secret. The runner's
 * sms-send Twilio client Base64-encodes the pair for HTTP Basic at call
 * time. Phase 3 (standalone-component credential migration).
 */
export interface ResolvedTwilioCredentials {
  readonly accountSid: string;
  readonly authToken: string;
}

/**
 * AWS SNS credentials. accessKeyId + region live on instance.metadata;
 * secretAccessKey lives in Vault. Distinct from ResolvedS3Credentials
 * because SNS endpoints are region-scoped but not bucket-scoped — adding
 * an optional `bucket` field here would muddle both shapes. Phase 3.
 */
export interface ResolvedAwsSnsCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly region: string;
}

/**
 * Kafka SASL credentials. brokers, saslMechanism, username, and ssl are
 * non-sensitive (live on instance.metadata); password and optionally caCert
 * are type=password/pem and live in Vault.
 */
export interface ResolvedKafkaSaslCredentials {
  readonly brokers: string;
  readonly saslMechanism: 'PLAIN' | 'SCRAM-SHA-256' | 'SCRAM-SHA-512';
  readonly username: string;
  readonly password: string;
  readonly ssl: boolean;
  readonly caCert?: string;
}

/**
 * AWS_ACCESS_KEY credentials. The 3-field base shape (accessKeyId,
 * secretAccessKey, region) is shared by all AWS vendors that use this authType:
 * aws-dynamodb, aws-kinesis, aws-lambda, aws-comprehend, aws-redshift,
 * aws-bedrock, and SQS (vendor='sqs').
 *
 * queueUrl is OPTIONAL here so the type correctly describes all callers.
 * At resolve time, the SQS arm (vendor === 'sqs') REQUIRES queueUrl and always
 * returns it; all other AWS vendors receive a 3-field envelope without it.
 *
 * Runner-side note: the SQS connector's _shared.ts interface (SqsAwsCreds)
 * must guard `queueUrl` with a runtime assertion or keep it as a required
 * field on its OWN local type — only the shared resolved type is relaxed here.
 * See cross-repo follow-up in Wave 1 gate.
 */
export interface ResolvedAwsAccessKeyCredentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly region: string;
  readonly queueUrl?: string;
}

/**
 * Discord webhook credentials. The entire URL is the secret — the channel
 * token is embedded in the path — so webhookUrl lives in Vault rather than
 * split across metadata + Vault. Phase 3.
 */
export interface ResolvedDiscordWebhookCredentials {
  readonly webhookUrl: string;
}

/**
 * SendGrid credentials. Single-field Bearer API key — the entire secret
 * lives in Vault as `apiKey`. Distinct envelope arm (SENDGRID_API_KEY)
 * rather than reusing API_KEY so future SendGrid-specific fields can extend
 * the shape without affecting unrelated API_KEY consumers. Phase 4.
 */
export interface ResolvedSendgridCredentials {
  readonly apiKey: string;
}

/**
 * SMTP credentials. Five-field generic-server shape: host/port/secure/username
 * are non-sensitive and live on ConnectorInstance.metadata; password is the
 * single Vault-backed secret. port is coerced to Number and secure to Boolean
 * at materialise time (the form stores them as strings). Phase 4.
 */
export interface ResolvedSmtpCredentials {
  readonly host: string;
  readonly port: number;
  readonly secure: boolean;
  readonly username: string;
  readonly password: string;
}

/**
 * Postgres credentials. Six-field shape: host/port/database/username/ssl are
 * non-sensitive metadata; password is the single Vault-backed secret. port is
 * coerced to Number at materialise time (the form stores it as a string). ssl
 * stays as the schema literal ('require' | 'disable') and is coerced to the
 * pg client's `ssl` option by the consuming component. Phase 5 (Task 5.1).
 */
export interface ResolvedPostgresCredentials {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly username: string;
  readonly password: string;
  readonly ssl: 'require' | 'disable';
}

/**
 * MySQL credentials. Six-field shape identical to ResolvedPostgresCredentials
 * (host/port/database/username/password + ssl). Distinct envelope arm so the
 * runner dispatcher loads `mysql2` rather than `pg`. Phase 5 (Task 5.2).
 */
export interface ResolvedMysqlCredentials {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly username: string;
  readonly password: string;
  readonly ssl: 'require' | 'disable';
}

/**
 * SQL Server (mssql) credentials. Six-field shape — server/port/database/
 * username/encrypt live on instance.metadata; password is the single Vault
 * secret. Field naming follows mssql idiom (`server` rather than `host`) and
 * the encrypt toggle replaces the postgres/mysql `ssl` mode select because
 * mssql's TLS model is a boolean on the driver options bag. encrypt is
 * coerced to Boolean and port to Number at materialise time. Phase 5
 * (Task 5.3).
 */
export interface ResolvedMssqlCredentials {
  readonly server: string;
  readonly port: number;
  readonly database: string;
  readonly username: string;
  readonly password: string;
  readonly encrypt: boolean;
}

/**
 * Zendesk credentials (authType=ZENDESK_OAUTH2). Two-field envelope:
 * subdomain is non-secret (lives on instance.metadata); accessToken is the
 * OAuth2 access token minted by the handshake (lives in Vault via SecretRef).
 * Mirrors ZendeskOAuth2CredentialsDTO in shared-dto.
 */
export interface ResolvedZendeskOAuth2Credentials {
  readonly subdomain: string;
  readonly accessToken: string;
}

/**
 * Google Cloud service account credentials (authType=GOOGLE_SERVICE_ACCOUNT).
 * Two-field envelope: projectId is non-secret (lives on instance.metadata);
 * serviceAccountJson is the full key JSON downloaded from GCP Console
 * (contains private_key — lives in Vault via SecretRef).
 * Resolved envelope matches `GcsCreds` in the runner's connector _shared.ts.
 */
export interface ResolvedGoogleServiceAccountCredentials {
  readonly projectId: string;
  readonly serviceAccountJson: string;
  /**
   * GCP region for region-scoped APIs (e.g., Vertex AI's `aiplatform.googleapis.com`).
   * Optional because GCS / BigQuery / Pub/Sub do not require it; vertex-ai
   * components validate presence at use-time and throw if missing.
   */
  readonly location?: string;
}

/**
 * Snowflake key-pair credentials (authType=SNOWFLAKE_KEYPAIR).
 * account/username/database/warehouse/schema/role are non-sensitive text
 * fields that live on instance.metadata. authMode is also non-sensitive (select).
 * privateKey is type=pem and lives in Vault via SecretRef.
 */
export interface ResolvedSnowflakeKeypairCredentials {
  readonly account: string;
  readonly username: string;
  readonly privateKey: string;
  readonly database: string;
  readonly warehouse: string;
  readonly schema: string;
  readonly role?: string;
}

/**
 * Snowflake username/password credentials (authType=SNOWFLAKE_PASSWORD).
 * Same metadata split as SNOWFLAKE_KEYPAIR but uses password (Vault) instead
 * of privateKey (Vault). authMode lives on metadata.
 */
export interface ResolvedSnowflakePasswordCredentials {
  readonly account: string;
  readonly username: string;
  readonly password: string;
  readonly database: string;
  readonly warehouse: string;
  readonly schema: string;
  readonly role?: string;
}

/**
 * Databricks PAT credentials (authType=DATABRICKS_PAT). Three-field envelope:
 * host and httpPath are non-sensitive text fields that live on instance.metadata.
 * token is the personal access token (type=password) and lives in Vault via SecretRef.
 */
export interface ResolvedDatabricksCredentials {
  readonly host: string;
  readonly token: string;
  readonly httpPath: string;
}

/**
 * GitHub PAT credentials (authType=GITHUB_PAT). Single field: the personal
 * access token (classic ghp_* or fine-grained github_pat_*). Stored entirely
 * in Vault — no metadata split needed.
 */
export interface ResolvedGitHubPatCredentials {
  readonly token: string;
}

/**
 * GitHub App credentials (authType=GITHUB_APP). Three-field envelope: appId,
 * privateKey, installationId. All three are sensitive — the privateKey signs
 * JWTs, the appId and installationId together identify the installation.
 * All three live in Vault; no metadata split.
 */
export interface ResolvedGitHubAppCredentials {
  readonly appId: string;
  readonly privateKey: string;
  readonly installationId: string;
}

/**
 * Microsoft 365 OAuth2 credentials (authType=MICROSOFT_OAUTH2).
 * tenantId and clientId are non-sensitive — live on instance.metadata.
 * `accessToken` is the short-lived bearer token svc refreshes JIT at resolve.
 * clientSecret and refreshToken STAY IN SVC (Vault) — they are never forwarded
 * to the runner. svc performs the `refresh_token` grant in
 * `materialiseMicrosoftOAuth2` (see `MicrosoftTokenService`); the runner used
 * to refresh on a 401 with the forwarded secret, but that secret no longer
 * crosses the boundary (matches the SugarCRM/PayPal svc-mints-only invariant).
 * grantedScopes is optional metadata (space-separated string).
 * dataverseUrl is optional metadata used only by the dynamics365 vendor
 * (per-org Web API base URL + OAuth scope source). m365 and power-bi
 * vendors leave it unset.
 */
export interface ResolvedMicrosoftOAuth2Credentials {
  readonly tenantId: string;
  readonly clientId: string;
  readonly accessToken: string;
  readonly grantedScopes?: string;
  readonly dataverseUrl?: string;
}

/**
 * Zendesk credentials (authType=ZENDESK_API_TOKEN). Three-field envelope:
 * subdomain + email are non-secret in principle but live in the Vault payload
 * alongside apiToken so the entire envelope rotates atomically when an admin
 * re-issues the token. Mirrors ZendeskApiTokenCredentialsDTO in shared-dto.
 */
export interface ResolvedZendeskApiTokenCredentials {
  readonly subdomain: string;
  readonly email: string;
  readonly apiToken: string;
}

/**
 * Airtable personal access token credentials (authType=AIRTABLE_PAT).
 * Single-field envelope — the token starts with "pat" and lives entirely in
 * Vault. No metadata split needed. Mirrors AirtablePatCredentialsDTO in
 * shared-dto.
 */
export interface ResolvedAirtablePatCredentials {
  readonly token: string;
}

/**
 * Airtable OAuth2 credentials (authType=AIRTABLE_OAUTH2). Two-field Vault
 * shape — both accessToken and refreshToken are produced by the PKCE OAuth2
 * handshake and stored encrypted via SecretRef. Airtable rotates the refresh
 * token on each use. Mirrors AirtableOAuth2CredentialsDTO in shared-dto.
 */
export interface ResolvedAirtableOAuth2Credentials {
  readonly accessToken: string;
  readonly refreshToken: string;
}

/**
 * Notion internal integration token credentials (authType=NOTION_INTERNAL).
 * Single-field envelope — the token (secret_* or ntn_*) lives entirely in
 * Vault. No metadata split needed because the only non-secret context is the
 * token prefix, which is implicit in the token string itself.
 */
export interface ResolvedNotionInternalCredentials {
  readonly token: string;
}

/**
 * Notion OAuth2 credentials (authType=NOTION_OAUTH2). Single-field Vault
 * envelope — the access token is produced by the Notion OAuth2 handshake and
 * is PERMANENT until revoked. There is NO refresh token. Mirrors
 * NotionOAuth2CredentialsDTO in shared-dto.
 */
export interface ResolvedNotionOAuth2Credentials {
  readonly accessToken: string;
}

/**
 * Linear API key credentials (authType=LINEAR_API_KEY).
 * Single-field pure-Vault envelope — the personal API key (lin_api_*) lives
 * entirely in Vault. No metadata split needed. Mirrors LinearApiKeyCredentialsDTO
 * in shared-dto.
 */
export interface ResolvedLinearApiKeyCredentials {
  readonly apiKey: string;
}

/**
 * Linear OAuth2 credentials (authType=LINEAR_OAUTH2). Two-field Vault envelope —
 * both accessToken and refreshToken are produced by the OAuth2 handshake and
 * stored encrypted via SecretRef. Access tokens expire (~10 min); refresh tokens
 * are long-lived. Mirrors LinearOAuth2CredentialsDTO in shared-dto.
 */
export interface ResolvedLinearOAuth2Credentials {
  readonly accessToken: string;
  readonly refreshToken: string;
}

/**
 * Intercom personal access token credentials (authType=INTERCOM_ACCESS_TOKEN).
 * Single-field Vault envelope — the token lives entirely in Vault. Intercom
 * access tokens are permanent until revoked; there is no expiry or refresh.
 * Mirrors IntercomAccessTokenCredentialsDTO in shared-dto.
 */
export interface ResolvedIntercomAccessTokenCredentials {
  readonly accessToken: string;
}

/**
 * Redis connection credentials. host/port/username/db/ssl are non-sensitive
 * (live on instance.metadata); password and optionally caCert are
 * type=password/pem and live in Vault.
 */
export interface ResolvedRedisConnectionCredentials {
  readonly host: string;
  readonly port: number;
  readonly username?: string;
  readonly password?: string;
  readonly db: number;
  readonly ssl: boolean;
  readonly caCert?: string;
}

/**
 * RabbitMQ userpass credentials. host/port/username/vhost/ssl are non-sensitive
 * (live on instance.metadata); password and optionally caCert are
 * type=password/pem and live in Vault.
 */
export interface ResolvedRabbitMqUserpassCredentials {
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly password: string;
  readonly vhost: string;
  readonly ssl: boolean;
  readonly caCert?: string;
}

/**
 * Intercom OAuth2 credentials (authType=INTERCOM_OAUTH2). Single-field Vault
 * envelope — the access token is produced by the Intercom OAuth2 handshake and
 * is PERMANENT until revoked. There is NO refresh token. Mirrors
 * IntercomOAuth2CredentialsDTO in shared-dto.
 */
export interface ResolvedIntercomOAuth2Credentials {
  readonly accessToken: string;
}

/**
 * Shopify custom-app access token credentials (authType=SHOPIFY_ACCESS_TOKEN).
 * Two-field envelope: shop is non-secret (lives on instance.metadata); accessToken
 * is the Admin API token (lives in Vault via SecretRef).
 * Mirrors ShopifyAccessTokenCredentialsDTO in shared-dto.
 */
export interface ResolvedShopifyAccessTokenCredentials {
  readonly shop: string;
  readonly accessToken: string;
}

/**
 * Shopify OAuth2 credentials (authType=SHOPIFY_OAUTH2). Two-field envelope:
 * shop is non-secret (lives on instance.metadata, written at OAuth callback);
 * accessToken is the OAuth-minted permanent token (lives in Vault via SecretRef).
 * No refresh token — Shopify OAuth2 tokens are permanent until revoked.
 * Mirrors ShopifyOAuth2CredentialsDTO in shared-dto.
 */
export interface ResolvedShopifyOAuth2Credentials {
  readonly shop: string;
  readonly accessToken: string;
}

/**
 * Jira API Token credentials (authType=JIRA_API_TOKEN). Three-field envelope:
 * domain (e.g. mycompany.atlassian.net) is non-secret (lives on instance.metadata);
 * email is non-secret (lives on instance.metadata); apiToken is the Vault-backed
 * secret. Mirrors JiraApiTokenCredentialsDTO in shared-dto.
 */
export interface ResolvedJiraApiTokenCredentials {
  readonly domain: string;
  readonly email: string;
  readonly apiToken: string;
}

/**
 * Jira OAuth2 credentials (authType=JIRA_OAUTH2). Three-field envelope:
 * cloudId is non-secret (UUID, lives on instance.metadata from the
 * accessible-resources endpoint); accessToken and refreshToken are the
 * OAuth2 handshake tokens (live in Vault via SecretRef).
 * Mirrors JiraOAuth2CredentialsDTO in shared-dto.
 */
export interface ResolvedJiraOAuth2Credentials {
  readonly cloudId: string;
  readonly accessToken: string;
  readonly refreshToken: string;
}

/**
 * Xero OAuth2 credentials (authType=XERO_OAUTH2). Three-field envelope:
 * tenantId is non-secret (UUID, lives on instance.metadata from the /connections
 * endpoint post-token-exchange); accessToken and refreshToken are the OAuth2
 * handshake tokens (live in Vault via SecretRef).
 * Mirrors XeroOAuth2CredentialsDTO in shared-dto.
 */
export interface ResolvedXeroOAuth2Credentials {
  readonly tenantId: string;
  readonly accessToken: string;
  readonly refreshToken: string;
}

/**
 * QuickBooks Online OAuth2 credentials (authType=QUICKBOOKS_OAUTH2). Three-field envelope:
 * realmId is non-secret (Intuit company ID, 6–20 digits, lives on instance.metadata
 * from the OAuth callback query param); accessToken and refreshToken are the OAuth2
 * handshake tokens (live in Vault via SecretRef). Access tokens expire in ~1 hour;
 * refresh tokens are ~100-day rolling (each use issues a new refresh token).
 * Mirrors QuickbooksOAuth2CredentialsDTO in shared-dto.
 */
export interface ResolvedQuickbooksOAuth2Credentials {
  readonly realmId: string;
  readonly accessToken: string;
  readonly refreshToken: string;
}

/**
 * LinkedIn OAuth2 credentials (authType=LINKEDIN_OAUTH2). Three-field envelope:
 * personId is non-secret (LinkedIn member ID, stripped from urn:li:person: URN,
 * lives on instance.metadata from the /v2/userinfo endpoint post-token-exchange);
 * accessToken (and optional refreshToken for MDP partners) live in Vault via SecretRef.
 * Access tokens are ~60 days for standard sign-in; standard sign-in does NOT issue
 * refresh tokens. refreshToken is therefore optional.
 * Mirrors LinkedinOAuth2CredentialsDTO in shared-dto.
 */
export interface ResolvedLinkedinOAuth2Credentials {
  readonly personId: string;
  readonly accessToken: string;
  readonly refreshToken?: string;
}

/**
 * Zoom OAuth2 credentials (authType=ZOOM_OAUTH2). Four-field envelope:
 * userId (Zoom user UUID, ~22 chars) and accountId are non-secret (live on
 * instance.metadata from the /v2/users/me endpoint post-token-exchange);
 * accessToken and refreshToken are the OAuth2 handshake tokens (live in Vault
 * via SecretRef). Access tokens expire in 1 hour; refresh tokens are 90-day
 * rolling and single-use.
 * Mirrors ZoomOAuth2CredentialsDTO in shared-dto.
 */
export interface ResolvedZoomOAuth2Credentials {
  readonly userId: string;
  readonly accountId: string;
  readonly accessToken: string;
  readonly refreshToken: string;
}

/**
 * Marketo Engage OAuth2 (client_credentials) credentials. Four-field envelope:
 * munchkinId (per-customer Marketo identifier, determines API base URL, non-secret)
 * and clientId live on instance.metadata; clientSecret lives in Vault.
 * accessToken is minted JIT during resolution — NOT persisted in Vault.
 * Tokens are 1-hour lived; re-minted on every flow run.
 * API base: `https://{munchkinId}.mktorest.com/rest/v1/`
 */
export interface ResolvedMarketoOAuth2Credentials {
  readonly munchkinId: string;
  readonly clientId: string;
  readonly accessToken: string;
}

/**
 * RingCentral OAuth2 (authType=RINGCENTRAL_OAUTH2). Five-field envelope:
 * environment ('sandbox'|'production'), accountId, and extensionId are non-secret
 * (live on instance.metadata, discovered via /restapi/v1.0/account/~/extension/~
 * immediately after the OAuth callback); accessToken and refreshToken live in Vault
 * via SecretRef. Access tokens expire in ~1 hour; refresh tokens are ~7 days (rolling).
 * v1 deferred-refresh: stale token forces re-connect via the OAuth modal.
 */
export interface ResolvedRingcentralOAuth2Credentials {
  readonly environment: 'sandbox' | 'production';
  readonly accountId: string;
  readonly extensionId: string;
  readonly accessToken: string;
  readonly refreshToken: string;
}

/**
 * PayPal client-credentials OAuth2 (authType=PAYPAL_OAUTH2). Three-field envelope:
 * environment ('sandbox' | 'live') and clientId are non-secret (live on
 * instance.metadata). accessToken is minted JIT by svc during resolution — NOT
 * persisted in Vault. The clientSecret NEVER leaves svc: it lives only in Vault
 * and is read solely by the resolve-time mint here (and the testAdapter); it is
 * NOT part of the resolved envelope handed to the runner.
 * API base: sandbox=https://api-m.sandbox.paypal.com  live=https://api-m.paypal.com
 */
export interface ResolvedPaypalOAuth2Credentials {
  readonly environment: 'sandbox' | 'live';
  readonly clientId: string;
  readonly accessToken: string;
}

/**
 * Pinterest OAuth2 credentials (authType=PINTEREST_OAUTH2). Three-field envelope:
 * username is non-secret (discovered via GET /v5/user_account post-token-exchange,
 * stored on instance.metadata). accessToken and refreshToken live in Vault via SecretRef.
 *
 * QUIRK: Pinterest does NOT expose a stable numeric user id. `username` is the
 * only identifier and CAN CHANGE if the user renames their account. Treat it as
 * a display hint; do NOT use as a stable foreign key.
 *
 * Access tokens: ~30 days. Refresh tokens: ~1 year (rolling) with continuous_refresh=true.
 * v1 deferred-refresh: stale tokens force re-connect via modal.
 */
export interface ResolvedPinterestOAuth2Credentials {
  readonly username: string;
  readonly accessToken: string;
  readonly refreshToken: string;
}

/**
 * Salesforce Marketing Cloud (SFMC) client_credentials OAuth2. Five-field envelope:
 *   - subdomain (TSSD, format mc[a-z0-9]+) — non-secret → instance.metadata
 *   - clientId — non-secret → instance.metadata
 *   - clientSecret — type=password → Vault (SecretRef)
 *   - accessToken — minted JIT via POST /v2/token — NOT persisted
 *   - restInstanceUrl — returned in token response, per-tenant REST API base URL — NOT persisted
 */
export interface ResolvedSfmcOAuth2Credentials {
  readonly subdomain: string;
  readonly clientId: string;
  readonly accessToken: string;
  readonly restInstanceUrl: string;
}

/**
 * Paylocity Web Link API client_credentials OAuth2. Four-field envelope:
 *   - companyId — non-secret → instance.metadata (path param on every API call)
 *   - clientId — non-secret → instance.metadata
 *   - clientSecret — type=password → Vault (SecretRef)
 *   - accessToken — minted JIT via POST to fixed token endpoint — NOT persisted
 *
 * There is NO per-customer subdomain. API base is always https://api.paylocity.com/api/v2/
 * Token endpoint: https://api.paylocity.com/IdentityServer/connect/token (HTTP Basic)
 * Scope: WebLinkAPI
 */
export interface ResolvedPaylocityOAuth2Credentials {
  readonly companyId: string;
  readonly clientId: string;
  readonly accessToken: string;
}

/**
 * Cvent event-management platform OAuth2 (client_credentials grant). Two-field envelope:
 *   - clientId — non-secret → instance.metadata
 *   - clientSecret — type=password → Vault (SecretRef)
 *   - accessToken — minted JIT via POST to fixed token endpoint — NOT persisted
 *
 * Fixed token endpoint (same for all customers — NO per-tenant subdomain):
 *   POST https://api-platform.cvent.com/ea/oauth2/token
 *   Authorization: Basic base64(clientId:clientSecret)
 *   Body: grant_type=client_credentials&scope=read_event_basic read_attendee_basic
 */
export interface ResolvedCventOAuth2Credentials {
  readonly clientId: string;
  readonly accessToken: string;
}

/**
 * SugarCRM OAuth2 (password grant). Four-field envelope:
 *   - instanceUrl — non-secret → instance.metadata (SSRF-guarded at validate time)
 *   - username    — non-secret → instance.metadata
 *   - clientId    — non-secret → instance.metadata (default 'sugar')
 *   - accessToken — minted JIT during resolution — NOT persisted
 *
 * Token endpoint: POST {instanceUrl}/rest/v11/oauth2/token
 * Body: { grant_type: 'password', client_id, client_secret, username, password, platform: 'base' }
 *
 * SSRF guard on instanceUrl enforced at svc validate time (enforceSchemaRegisteredUrlSsrfGuard)
 * and in the runner client factory (assertPublicUrl).
 * Vault stores: `{ password, clientSecret? }`. Instance metadata stores: `{ instanceUrl, username, clientId }`.
 */
export interface ResolvedSugarcrmOAuth2Credentials {
  readonly instanceUrl: string;
  readonly username: string;
  readonly clientId: string;
  readonly accessToken: string;
}

/**
 * Domo data-platform OAuth2 (client_credentials grant). Three-field envelope:
 *   - clientId — non-secret → instance.metadata
 *   - clientSecret — type=password → Vault (SecretRef)
 *   - accessToken — minted JIT during resolution — NOT persisted
 *
 * Fixed token endpoint (same for all customers — NO per-tenant subdomain):
 *   POST https://api.domo.com/oauth/token?grant_type=client_credentials&scope=data%20user
 *   Authorization: Basic base64(clientId:clientSecret)
 *
 * NO SSRF guard needed — host is fixed to api.domo.com.
 * Vault stores only `{ clientSecret }`. Instance metadata stores `{ clientId }`.
 */
export interface ResolvedDomoOAuth2Credentials {
  readonly clientId: string;
  readonly accessToken: string;
}

/**
 * ZoomInfo PKI / JWT server-to-server authentication. Three-field envelope:
 *   - username  — ZoomInfo account username — non-secret → instance.metadata
 *   - clientId  — ZoomInfo API client ID — non-secret → instance.metadata
 *   - accessToken — minted JIT during resolution — NOT persisted
 *
 * Auth flow: RS256-signed client JWT → POST /authenticate → { jwt } access token (~60 min).
 * Fixed host api.zoominfo.com — NO SSRF guard needed.
 * Vault stores only `{ privateKey }`. Instance metadata stores `{ username, clientId }`.
 */
export interface ResolvedZoominfoPkiCredentials {
  readonly username: string;
  readonly clientId: string;
  readonly accessToken: string;
}

/**
 * Anaplan Basic-auth JIT token minting. Two-field resolved envelope:
 *   - username   — Anaplan account email — non-secret → instance.metadata
 *   - accessToken — minted JIT via POST https://auth.anaplan.com/token/authenticate
 *                  with Authorization: Basic base64(username:password) — NOT persisted.
 *
 * Fixed hosts auth.anaplan.com + api.anaplan.com — NO SSRF guard needed.
 * Vault stores only `{ password }`. Instance metadata stores `{ username }`.
 * Runner sends: `Authorization: AnaplanAuthToken {accessToken}`.
 */
export interface ResolvedAnaplanBasicCredentials {
  readonly username: string;
  readonly accessToken: string;
}

/**
 * Credential shape for an LDAP ConnectorInstance (authType=LDAP_BIND).
 *
 * Simple bind — the runner opens an `ldapts` Client against the url,
 * performs a simple bind with bindDN + bindPassword, runs the action, and
 * always unbinds in a finally block. No JIT token mint.
 *
 * url + bindDN come from instance.metadata (non-secret, type=text/url).
 * bindPassword comes from Vault (type=password).
 *
 * NOTE: The cloud runner targets PUBLICLY-REACHABLE LDAPS endpoints.
 * The SSRF guard in assertPublicHost (runner-side) and
 * enforceSchemaRegisteredUrlSsrfGuard (svc-side) blocks private hosts.
 *
 * Resolved envelope:
 * `{ authType: 'LDAP_BIND', creds: { url, bindDN, bindPassword } }`.
 * The bindPassword MUST NOT appear in any log or error message.
 */
export interface ResolvedLdapBindCredentials {
  readonly url: string;
  readonly bindDN: string;
  readonly bindPassword: string;
}

/**
 * AdRoll (NextRoll) OAuth2 credential shape (authType=ADROLL_OAUTH2).
 *
 * advertisableEid is non-secret → lives on instance.metadata (discovered via
 * GET /api/v1/organization/get_advertisables immediately after the OAuth token
 * exchange). accessToken and refreshToken (type=password) live in Vault.
 *
 * Key quirk: every NextRoll API call also requires ?apikey={clientId}. The
 * clientId is stored in instance.metadata (non-secret) and is the platform
 * OAuth app's client_id (NOT the client_secret). The runner reads it from
 * instance.metadata and appends it to every request.
 *
 * Access tokens expire ~24 hours; refresh tokens ~1 year (rolling).
 * v1 deferred-refresh: stale token forces re-connect via OAuth modal.
 *
 * SECURITY (adroll-secrev P2): the ~1-year refresh token lives in Vault but is
 * deliberately NOT included in the runner-facing envelope — the runner never
 * refreshes in v1, so exporting it would only widen the blast radius of a runner
 * compromise. When token-refresh ships (v2) it stays svc-side behind a dedicated
 * endpoint.
 *
 * Resolved envelope:
 * `{ authType: 'ADROLL_OAUTH2', creds: { advertisableEid, accessToken } }`.
 */
export interface ResolvedAdrollOAuth2Credentials {
  readonly advertisableEid: string;
  readonly accessToken: string;
}

/**
 * Coupa spend-management platform OAuth2 (client_credentials grant). Four-field envelope:
 *   - instanceName — per-tenant subdomain (e.g. `acme`) — non-secret → instance.metadata
 *   - clientId — non-secret → instance.metadata
 *   - clientSecret — type=password → Vault (SecretRef)
 *   - accessToken — minted JIT during resolution — NOT persisted
 *
 * Per-customer token endpoint:
 *   POST https://{instanceName}.coupahost.com/oauth2/token
 *   Authorization: Basic base64(clientId:clientSecret)
 *   Body: grant_type=client_credentials&scope=<COUPA_DEFAULT_SCOPES>
 * Per-customer API base: https://{instanceName}.coupahost.com/api/
 *
 * SSRF guard: instanceName is validated against /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/i
 * at both the DTO layer and inside CoupaTokenService.mintToken.
 */
export interface ResolvedCoupaOAuth2Credentials {
  readonly instanceName: string;
  readonly clientId: string;
  readonly accessToken: string;
}

/**
 * OneLogin OAuth2 client_credentials (authType=ONELOGIN_OAUTH2). Three-field envelope:
 * subdomain and clientId are non-secret (live on instance.metadata);
 * clientSecret is type=password (lives in Vault);
 * accessToken is minted JIT — never persisted in Vault.
 *
 * Token endpoint: POST https://{subdomain}.onelogin.com/auth/oauth2/v2/token
 * Authorization: Basic base64("{clientId}:{clientSecret}")
 *
 * SSRF guard: subdomain is validated against /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$|^[a-z0-9]{2}$/i
 * at both the DTO layer and inside OneloginTokenService.mintToken.
 */
export interface ResolvedOneloginOAuth2Credentials {
  readonly subdomain: string;
  readonly clientId: string;
  readonly accessToken: string;
}

/**
 * Generic HTTP — five resolved shapes, one per authType. The component picks
 * the right one off the discriminated envelope.
 */
export interface ResolvedGenericHttpBearerCredentials {
  readonly token: string;
}
export interface ResolvedGenericHttpBasicCredentials {
  readonly username: string;
  readonly password: string;
}
export interface ResolvedGenericHttpApiKeyCredentials {
  readonly headerName: string;
  readonly value: string;
}
/**
 * generic_http (BYO) OAuth2 client-credentials envelope.
 *
 * svc mints the token JIT at resolve-time against the user-supplied tokenUrl
 * (see `materialiseGenericHttpOAuth2` + `GenericHttpTokenService`) and forwards
 * ONLY the short-lived `accessToken`. clientId / clientSecret / tokenUrl /
 * scopes STAY IN SVC (Vault + metadata) — the runner used to mint the token
 * itself with the forwarded secret, but none of that material crosses the
 * boundary anymore.
 */
export interface ResolvedGenericHttpOAuth2ClientCredentialsCredentials {
  readonly accessToken: string;
}

/**
 * Discriminated payload for the runner-facing
 * `GET /internal/connector-instances/:id/resolved-credentials` endpoint.
 *
 * The `authType` discriminator lets the runner-side
 * `connectorInstanceResolver` dispatch on shape without re-querying svc.
 *
 * NOTE: `S3_ACCESS_KEY` is a forward-declared string literal (not the
 * enum value) because the enum addition lands with Plan C; the
 * runner-side dispatcher is keyed off this string so envelopes built
 * today are compatible with the resolver shipping in this round.
 *
 * Spec: meta/docs/superpowers/specs/2026-05-11-sftp-connector-design.md §3.7
 */
export type ResolvedConnectorCredentialsEnvelope =
  | { authType: 'S3_ACCESS_KEY'; creds: ResolvedS3Credentials }
  | { authType: ConnectorAuthTypeENUM.SFTP; creds: ResolvedSftpCredentials }
  | { authType: ConnectorAuthTypeENUM.BOT_TOKEN; creds: ResolvedSlackCredentials }
  // No MTLS_OAUTH2 (ADP) member: ADP creds never materialise into a
  // runner-facing envelope — they're used only by AdpProxyService over mTLS.
  // Phase 6+: vendor-arm API_KEY for Stripe / HubSpot / Pipedrive / Calendly.
  // The generic_http arm below also uses API_KEY but is disambiguated by its
  // explicit `vendor: 'generic_http'` discriminator. Vendor-arm API_KEY is
  // the dispatch target whenever connector.vendor !== 'generic_http'.
  | { authType: ConnectorAuthTypeENUM.API_KEY; creds: ResolvedApiKeyCredentials }
  // Jobvite: two-field API_KEY (apiKey + apiSecret) — both password-typed,
  // both stored in Vault. Vendor-specific arm intercepts before the generic
  // API_KEY arm so apiSecret is not silently dropped.
  | { vendor: 'jobvite'; authType: ConnectorAuthTypeENUM.API_KEY; creds: ResolvedJobviteCredentials }
  // Trello: two-field API_KEY (apiKey + token) — both password-typed, both stored
  // in Vault. Generic arm drops token; vendor arm intercepts before fallthrough.
  | { vendor: 'trello'; authType: ConnectorAuthTypeENUM.API_KEY; creds: ResolvedTrelloCredentials }
  // Copper: two-field API_KEY (apiKey from Vault + email from metadata). Runner uses
  // email as the X-PW-UserEmail header on every request. Generic arm drops email.
  | { vendor: 'copper'; authType: ConnectorAuthTypeENUM.API_KEY; creds: ResolvedCopperCredentials }
  // ConnectWise: five-field API_KEY (clientId/publicKey/privateKey from Vault +
  // companyId/siteUrl from metadata). Generic arm drops all metadata fields.
  // siteUrl is a bare hostname (e.g. api-na.myconnectwise.net), not a full URL.
  | { vendor: 'connectwise'; authType: ConnectorAuthTypeENUM.API_KEY; creds: ResolvedConnectwiseCredentials }
  // Contentful: two-field API_KEY (accessToken from Vault + spaceId from metadata).
  // Vendor arm intercepts before the generic API_KEY fallthrough so spaceId is not
  // silently dropped. authType is the real API_KEY enum value.
  | { vendor: 'contentful'; authType: ConnectorAuthTypeENUM.API_KEY; creds: ResolvedContentfulCredentials }
  // Sentry: two-field API_KEY (authToken from Vault + organization from metadata).
  // Generic arm drops organization; vendor arm intercepts before fallthrough.
  | { vendor: 'sentry'; authType: ConnectorAuthTypeENUM.API_KEY; creds: ResolvedSentryCredentials }
  // Splunk: two-field API_KEY (token from Vault + baseUrl from metadata).
  // baseUrl is SSRF-validated at svc validate time (enforceSchemaRegisteredUrlSsrfGuard).
  // Generic arm drops baseUrl; vendor arm intercepts before fallthrough.
  | { vendor: 'splunk'; authType: ConnectorAuthTypeENUM.API_KEY; creds: ResolvedSplunkCredentials }
  // Zoho CRM / Books / Desk: Self-Client refresh-token flow. refreshToken and clientSecret
  // live in Vault; clientId and dataCenter are non-secret (metadata). svc mints a short-lived
  // accessToken JIT (Redis-cached, TTL ~3540s) and forwards only the accessToken + optional
  // apiDomain to the runner. Vendor-specific arms so organizationId (Books) and orgId/baseUrl
  // (Desk) are not silently dropped by the generic API_KEY arm.
  // The accounts.zoho.{dc} URL is derived from a closed dataCenter enum — NOT user-supplied.
  | { vendor: 'zoho-crm'; authType: ConnectorAuthTypeENUM.API_KEY; creds: ResolvedZohoCredentials }
  | { vendor: 'zoho-books'; authType: ConnectorAuthTypeENUM.API_KEY; creds: ResolvedZohoCredentials }
  | { vendor: 'zoho-desk'; authType: ConnectorAuthTypeENUM.API_KEY; creds: ResolvedZohoCredentials }
  // Phase 6 last-mile: vendor-specific multi-field arms for the final two
  // legacy connectors (Azure Blob Storage, Salesforce).
  | { authType: ConnectorAuthTypeENUM.AZURE_BLOB_KEY; creds: ResolvedAzureBlobCredentials }
  | { authType: ConnectorAuthTypeENUM.SALESFORCE_USERPASS; creds: ResolvedSalesforceCredentials }
  // Phase 7: single Google vendor arm covers Gmail + Drive + future Google
  // products. Components dispatch by their own static `vendor='google'` and
  // their declared `requiredScopes`, not by sub-authType.
  | { authType: ConnectorAuthTypeENUM.GOOGLE_OAUTH2; creds: ResolvedGoogleOAuth2Credentials }
  // Phase 1 (standalone-component credential migration): Ollama. No Vault
  // payload — baseUrl lives on instance.metadata. Resolver short-circuits
  // before the SecretRef lookup for this authType.
  | { authType: ConnectorAuthTypeENUM.OLLAMA_CONNECTION; creds: ResolvedOllamaCredentials }
  // Phase 3 (standalone-component credential migration): messaging-class
  // vendor arms. Twilio + AWS SNS have multi-field shapes; Discord stores
  // the entire URL as a single Vault secret. None reuse existing arms
  // because Twilio's accountSid+authToken pair doesn't fit API_KEY, AWS
  // SNS lacks S3's `bucket`, and Discord's webhookUrl is semantically
  // distinct from `apiKey`.
  | { authType: ConnectorAuthTypeENUM.TWILIO; creds: ResolvedTwilioCredentials }
  | { authType: ConnectorAuthTypeENUM.AWS_SNS; creds: ResolvedAwsSnsCredentials }
  | { authType: ConnectorAuthTypeENUM.DISCORD_WEBHOOK; creds: ResolvedDiscordWebhookCredentials }
  // Phase 4 (standalone-component credential migration): email-class vendor
  // arms. SendGrid is pure-Vault (single apiKey field); SMTP splits
  // host/port/secure/username to metadata and password to Vault. Distinct
  // arms prevent future SendGrid-specific fields from polluting the generic
  // API_KEY shape, and keep SMTP's multi-field shape self-documenting.
  | { authType: ConnectorAuthTypeENUM.SENDGRID_API_KEY; creds: ResolvedSendgridCredentials }
  | { authType: ConnectorAuthTypeENUM.SMTP; creds: ResolvedSmtpCredentials }
  // Phase 5 (standalone-component credential migration): database-class vendor
  // arms. Each vendor has its own arm even though postgres/mysql share field
  // shape because the runner dispatcher must load the matching driver (pg vs
  // mysql2 vs mssql.ConnectionPool). mssql renames host→server and replaces
  // ssl→encrypt to match its driver idiom.
  | { authType: ConnectorAuthTypeENUM.POSTGRES_USERPASS; creds: ResolvedPostgresCredentials }
  | { authType: ConnectorAuthTypeENUM.MYSQL_USERPASS; creds: ResolvedMysqlCredentials }
  | { authType: ConnectorAuthTypeENUM.MSSQL_USERPASS; creds: ResolvedMssqlCredentials }
  // GCS service account: two-field envelope (projectId + serviceAccountJson).
  // projectId is non-secret (metadata); serviceAccountJson is the full key
  // JSON that includes private_key (Vault). The runner-side GCS components
  // parse the JSON and instantiate @google-cloud/storage.Storage with it.
  | { authType: ConnectorAuthTypeENUM.GOOGLE_SERVICE_ACCOUNT; creds: ResolvedGoogleServiceAccountCredentials }
  // Zendesk: three-field envelope (subdomain + email + apiToken). All three
  // live in Vault so token rotation is atomic — there is no stable credential
  // id to track separately because Zendesk issues a brand-new token on every
  // re-issue.
  | { authType: ConnectorAuthTypeENUM.ZENDESK_API_TOKEN; creds: ResolvedZendeskApiTokenCredentials }
  // Zendesk OAuth2: two-field envelope — subdomain lives on instance.metadata
  // (non-secret text) and accessToken lives in Vault (OAuth2 handshake-minted).
  | { authType: ConnectorAuthTypeENUM.ZENDESK_OAUTH2; creds: ResolvedZendeskOAuth2Credentials }
  // Airtable PAT: single-field envelope — the personal access token lives
  // entirely in Vault. No metadata split.
  | { authType: ConnectorAuthTypeENUM.AIRTABLE_PAT; creds: ResolvedAirtablePatCredentials }
  // Airtable OAuth2: two-field Vault envelope — accessToken + refreshToken
  // produced by PKCE handshake. Refresh token is rotated on each use.
  | { authType: ConnectorAuthTypeENUM.AIRTABLE_OAUTH2; creds: ResolvedAirtableOAuth2Credentials }
  // Notion internal: single-field Vault envelope (token — secret_* or ntn_*).
  // No metadata split; the prefix is implicit in the token string.
  | { authType: ConnectorAuthTypeENUM.NOTION_INTERNAL; creds: ResolvedNotionInternalCredentials }
  // Notion OAuth2: single-field Vault envelope (accessToken). Notion tokens are
  // permanent — there is no refresh token in the envelope.
  | { authType: ConnectorAuthTypeENUM.NOTION_OAUTH2; creds: ResolvedNotionOAuth2Credentials }
  // GitHub PAT: single-field envelope — the personal access token lives entirely
  // in Vault. No metadata split.
  | { authType: ConnectorAuthTypeENUM.GITHUB_PAT; creds: ResolvedGitHubPatCredentials }
  // GitHub App: three-field envelope — appId, privateKey, installationId. All
  // three are sensitive and live in Vault.
  | { authType: ConnectorAuthTypeENUM.GITHUB_APP; creds: ResolvedGitHubAppCredentials }
  // Microsoft 365: six-field envelope — tenantId/clientId/grantedScopes live on
  // metadata (non-sensitive text fields); clientSecret/accessToken/refreshToken
  // live in Vault (password fields). svc refreshes the access token JIT at
  // resolve-time via MicrosoftTokenService; ONLY the short-lived accessToken +
  // non-secret tenantId/clientId cross to the runner. clientSecret and
  // refreshToken stay in svc (Vault) and are never forwarded to the runner.
  | { authType: ConnectorAuthTypeENUM.MICROSOFT_OAUTH2; creds: ResolvedMicrosoftOAuth2Credentials }
  // Snowflake: two auth modes. Both split non-sensitive fields to metadata and
  // the single secret (privateKey or password) to Vault.
  | { authType: ConnectorAuthTypeENUM.SNOWFLAKE_KEYPAIR; creds: ResolvedSnowflakeKeypairCredentials }
  | { authType: ConnectorAuthTypeENUM.SNOWFLAKE_PASSWORD; creds: ResolvedSnowflakePasswordCredentials }
  // Databricks PAT: three-field envelope. host and httpPath are non-sensitive
  // (live on instance.metadata); token is type=password and lives in Vault.
  | { authType: ConnectorAuthTypeENUM.DATABRICKS_PAT; creds: ResolvedDatabricksCredentials }
  // AWS_ACCESS_KEY: 3-field base envelope shared by all AWS vendors using this authType.
  // SQS (vendor='sqs') additionally returns queueUrl (present in creds); all other
  // AWS vendors (dynamodb, kinesis, lambda, comprehend, redshift, bedrock, etc.) omit it.
  // accessKeyId + region (+ optionally queueUrl for SQS) are non-sensitive (metadata);
  // secretAccessKey is type=password (Vault).
  | { authType: ConnectorAuthTypeENUM.AWS_ACCESS_KEY; creds: ResolvedAwsAccessKeyCredentials }
  // KAFKA_SASL: six-field envelope. brokers, saslMechanism, username, ssl are
  // non-sensitive (metadata); password and caCert are type=password/pem (Vault).
  | { authType: ConnectorAuthTypeENUM.KAFKA_SASL; creds: ResolvedKafkaSaslCredentials }
  // Phase 4: generic_http arms add a `vendor` discriminator so the runner
  // dispatcher can branch on (vendor, authType) — necessary because BASIC,
  // API_KEY, and NONE are shared with other auth schemes in the enum but
  // mean something specific in the generic_http context.
  | { vendor: 'generic_http'; authType: ConnectorAuthTypeENUM.NONE; creds: Record<string, never> }
  | { vendor: 'generic_http'; authType: ConnectorAuthTypeENUM.BEARER; creds: ResolvedGenericHttpBearerCredentials }
  | { vendor: 'generic_http'; authType: ConnectorAuthTypeENUM.BASIC; creds: ResolvedGenericHttpBasicCredentials }
  | { vendor: 'generic_http'; authType: ConnectorAuthTypeENUM.API_KEY; creds: ResolvedGenericHttpApiKeyCredentials }
  | { vendor: 'generic_http'; authType: ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS; creds: ResolvedGenericHttpOAuth2ClientCredentialsCredentials }
  // MCP server: Bearer or unauthenticated. serverUrl lives on metadata;
  // optional token lives in Vault.
  | { vendor: 'mcp'; authType: ConnectorAuthTypeENUM.BEARER; creds: { serverUrl: string; token: string } }
  | { vendor: 'mcp'; authType: ConnectorAuthTypeENUM.NONE; creds: { serverUrl: string } }
  // Intercom: two auth modes, both single-field pure-Vault envelopes.
  // Access tokens are permanent — no refresh token, no expiry.
  | { authType: ConnectorAuthTypeENUM.INTERCOM_ACCESS_TOKEN; creds: ResolvedIntercomAccessTokenCredentials }
  | { authType: ConnectorAuthTypeENUM.INTERCOM_OAUTH2; creds: ResolvedIntercomOAuth2Credentials }
  // Shopify: two auth modes. Both have a two-field shape (shop on metadata,
  // accessToken in Vault). Tokens are permanent — no refresh token, no expiry.
  | { authType: ConnectorAuthTypeENUM.SHOPIFY_ACCESS_TOKEN; creds: ResolvedShopifyAccessTokenCredentials }
  | { authType: ConnectorAuthTypeENUM.SHOPIFY_OAUTH2; creds: ResolvedShopifyOAuth2Credentials }
  // Jira API Token: three-field envelope — domain + email live on instance.metadata
  // (non-secret text fields); apiToken is type=password and lives in Vault.
  | { authType: ConnectorAuthTypeENUM.JIRA_API_TOKEN; creds: ResolvedJiraApiTokenCredentials }
  // Jira OAuth2: three-field envelope — cloudId lives on instance.metadata (UUID);
  // accessToken and refreshToken live in Vault (OAuth2 handshake-minted).
  | { authType: ConnectorAuthTypeENUM.JIRA_OAUTH2; creds: ResolvedJiraOAuth2Credentials }
  // Xero OAuth2: three-field envelope — tenantId lives on instance.metadata (UUID,
  // discovered from /connections post-token-exchange); accessToken and refreshToken
  // live in Vault (OAuth2 handshake-minted). Access tokens expire in 30 min;
  // refresh tokens are 60-day rolling and single-use.
  | { authType: ConnectorAuthTypeENUM.XERO_OAUTH2; creds: ResolvedXeroOAuth2Credentials }
  // QuickBooks Online OAuth2: three-field envelope — realmId (Intuit company ID, digits)
  // lives on instance.metadata (from OAuth callback query param); accessToken and
  // refreshToken live in Vault (OAuth2 handshake-minted). Access tokens expire in ~1 hour;
  // refresh tokens are ~100-day rolling and rotate on each use.
  | { authType: ConnectorAuthTypeENUM.QUICKBOOKS_OAUTH2; creds: ResolvedQuickbooksOAuth2Credentials }
  // Linear API key: single-field pure-Vault envelope — the personal API key
  // (lin_api_*) lives entirely in Vault. Bearer token auth.
  | { authType: ConnectorAuthTypeENUM.LINEAR_API_KEY; creds: ResolvedLinearApiKeyCredentials }
  // Linear OAuth2: two-field Vault envelope — accessToken + refreshToken produced
  // by the OAuth2 handshake. Access tokens expire; refresh tokens are long-lived.
  | { authType: ConnectorAuthTypeENUM.LINEAR_OAUTH2; creds: ResolvedLinearOAuth2Credentials }
  // REDIS_CONNECTION: seven-field envelope. host/port/username/db/ssl are
  // non-sensitive (metadata); password and caCert are type=password/pem (Vault).
  | { authType: ConnectorAuthTypeENUM.REDIS_CONNECTION; creds: ResolvedRedisConnectionCredentials }
  // RABBITMQ_USERPASS: seven-field envelope. host/port/username/vhost/ssl are
  // non-sensitive (metadata); password and caCert are type=password/pem (Vault).
  | { authType: ConnectorAuthTypeENUM.RABBITMQ_USERPASS; creds: ResolvedRabbitMqUserpassCredentials }
  // LinkedIn OAuth2: three-field envelope — personId lives on instance.metadata (member ID,
  // stripped from urn:li:person: URN, discovered from /v2/userinfo post-token-exchange);
  // accessToken lives in Vault (and optional refreshToken for MDP partners). Access tokens
  // are ~60-day for standard sign-in; standard sign-in does NOT issue refresh tokens.
  | { authType: ConnectorAuthTypeENUM.LINKEDIN_OAUTH2; creds: ResolvedLinkedinOAuth2Credentials }
  // Zoom OAuth2: four-field envelope — userId (~22-char UUID) and accountId live on
  // instance.metadata (discovered from GET /v2/users/me post-token-exchange);
  // accessToken and refreshToken live in Vault (OAuth2 handshake-minted). Access tokens
  // expire in 1 hour; refresh tokens are 90-day rolling and single-use.
  | { authType: ConnectorAuthTypeENUM.ZOOM_OAUTH2; creds: ResolvedZoomOAuth2Credentials }
  // Marketo OAuth2 (client_credentials): three-field envelope — munchkinId and clientId
  // live on instance.metadata (non-secret, user-supplied in modal); clientSecret lives in
  // Vault. accessToken is minted JIT during resolution (NOT persisted in Vault) using
  // GET /identity/oauth/token?grant_type=client_credentials&client_id=...&client_secret=...
  // Tokens are 1-hour lived; re-minted on every flow run.
  | { authType: ConnectorAuthTypeENUM.MARKETO_OAUTH2; creds: ResolvedMarketoOAuth2Credentials }
  // PayPal OAuth2 (client_credentials): four-field envelope — environment ('sandbox'|'live')
  // and clientId live on instance.metadata (non-secret, user-supplied in modal); clientSecret
  // lives in Vault. accessToken is minted JIT during resolution (NOT persisted in Vault) via
  // HTTP Basic (clientId:clientSecret) against the PayPal token endpoint. Tokens are ~9h lived;
  // re-minted on every flow run.
  | { authType: ConnectorAuthTypeENUM.PAYPAL_OAUTH2; creds: ResolvedPaypalOAuth2Credentials }
  // RingCentral OAuth2 (authorization-code): five-field envelope — environment ('sandbox'|'production'),
  // accountId, and extensionId live on instance.metadata (discovered from
  // GET /restapi/v1.0/account/~/extension/~ post-token-exchange); accessToken and refreshToken
  // live in Vault (OAuth2 handshake-minted). Access tokens expire in ~1 hour; refresh tokens ~7 days (rolling).
  | { authType: ConnectorAuthTypeENUM.RINGCENTRAL_OAUTH2; creds: ResolvedRingcentralOAuth2Credentials }
  // Pinterest OAuth2 (authorization-code): three-field envelope — username lives on
  // instance.metadata (discovered from GET /v5/user_account post-token-exchange); accessToken
  // and refreshToken live in Vault (OAuth2 handshake-minted with continuous_refresh=true).
  // QUIRK: Pinterest does not expose a stable numeric user id; username CAN CHANGE on rename.
  // Access tokens ~30 days; refresh tokens ~1 year rolling.
  | { authType: ConnectorAuthTypeENUM.PINTEREST_OAUTH2; creds: ResolvedPinterestOAuth2Credentials }
  // SFMC OAuth2 (client_credentials): five-field envelope — subdomain (TSSD) and clientId live
  // on instance.metadata (non-secret, user-supplied in modal); clientSecret lives in Vault.
  // accessToken and restInstanceUrl are minted JIT during resolution (NOT persisted in Vault)
  // via POST /v2/token. Tokens are short-lived (~20min–1h); re-minted on every flow run.
  // restInstanceUrl comes from the token response and is the per-tenant REST API base URL.
  | { authType: ConnectorAuthTypeENUM.SFMC_OAUTH2; creds: ResolvedSfmcOAuth2Credentials }
  // Paylocity OAuth2 (client_credentials): four-field envelope — companyId and clientId live
  // on instance.metadata (non-secret, user-supplied in modal); clientSecret lives in Vault.
  // accessToken is minted JIT during resolution (NOT persisted in Vault) via HTTP Basic against
  // the fixed token endpoint. There is no per-customer subdomain.
  | { authType: ConnectorAuthTypeENUM.PAYLOCITY_OAUTH2; creds: ResolvedPaylocityOAuth2Credentials }
  // Cvent OAuth2 (client_credentials): two-field envelope — clientId lives on instance.metadata
  // (non-secret); clientSecret lives in Vault. accessToken is minted JIT during resolution
  // (NOT persisted in Vault). Fixed token endpoint — NO per-tenant subdomain.
  | { authType: ConnectorAuthTypeENUM.CVENT_OAUTH2; creds: ResolvedCventOAuth2Credentials }
  // Coupa OAuth2 (client_credentials): four-field envelope — instanceName and clientId live
  // on instance.metadata (non-secret, instanceName drives both token URL and API base URL);
  // clientSecret lives in Vault. accessToken is minted JIT during resolution (NOT persisted
  // in Vault). Per-tenant token endpoint and API base URL — SSRF-guarded by instanceName regex.
  | { authType: ConnectorAuthTypeENUM.COUPA_OAUTH2; creds: ResolvedCoupaOAuth2Credentials }
  // Azure Cosmos DB master-key auth: endpoint is non-sensitive (lives on instance.metadata);
  // key is the account master key (type=password, lives in Vault via SecretRef). The
  // @azure/cosmos SDK signs outbound requests locally using HMAC-SHA256 — no JIT token mint.
  // SSRF guard enforced at test-credential time: endpoint must match
  // /^https:\/\/[A-Za-z0-9][A-Za-z0-9-]{0,62}\.documents\.azure\.com(:\d{1,5})?\/?$/
  | { authType: ConnectorAuthTypeENUM.AZURE_COSMOS_KEY; creds: ResolvedAzureCosmosCredentials }
  // MongoDB connection-string auth: connectionString is the full MongoDB URI (Vault);
  // database is an optional override from instance.metadata. Dedicated authType so the
  // resolver reads parsed.connectionString rather than the generic parsed.apiKey.
  // Audit ref: 2026-05-29-runner-connectors-security.md [CRITICAL]
  | { authType: ConnectorAuthTypeENUM.MONGODB_CONNECTION_STRING; creds: ResolvedMongoDbCredentials }
  // WooCommerce REST API auth: consumerKey + consumerSecret in Vault; storeUrl in metadata.
  // Dedicated authType so the resolver reads parsed.consumerKey/consumerSecret rather than
  // the generic parsed.apiKey. storeUrl SSRF is enforced at svc validate time
  // (enforceSchemaRegisteredUrlSsrfGuard, case 'woocommerce'). (S7 resolved.)
  // Audit ref: 2026-05-29-runner-connectors-security.md [CRITICAL]
  | { authType: ConnectorAuthTypeENUM.WOOCOMMERCE_API_KEY; creds: ResolvedWoocommerceCredentials }
  // Domo OAuth2 (client_credentials): two-field envelope — clientId lives on instance.metadata
  // (non-secret); clientSecret lives in Vault. accessToken is minted JIT during resolution
  // (NOT persisted in Vault). Fixed host api.domo.com — NO SSRF guard needed.
  | { authType: ConnectorAuthTypeENUM.DOMO_OAUTH2; creds: ResolvedDomoOAuth2Credentials }
  // SugarCRM OAuth2 (password grant): instanceUrl + username + clientId on instance.metadata
  // (non-secret); password + clientSecret in Vault. accessToken minted JIT during resolution.
  // instanceUrl is user-supplied → SSRF-guarded at svc validate time + runner client factory.
  | { authType: ConnectorAuthTypeENUM.SUGARCRM_OAUTH2; creds: ResolvedSugarcrmOAuth2Credentials }
  // ZoomInfo PKI / JWT: username + clientId on instance.metadata (non-secret);
  // privateKey in Vault. accessToken is minted JIT via RS256 JWT → POST /authenticate.
  // Fixed host api.zoominfo.com — NO SSRF guard needed.
  | { authType: ConnectorAuthTypeENUM.ZOOMINFO_PKI; creds: ResolvedZoominfoPkiCredentials }
  // Anaplan Basic-auth JIT token mint: username on instance.metadata (non-secret);
  // password in Vault. accessToken is minted JIT via POST to fixed auth.anaplan.com endpoint.
  // Runner sends Authorization: AnaplanAuthToken {accessToken}.
  // Fixed hosts auth.anaplan.com + api.anaplan.com — NO SSRF guard needed.
  | { authType: ConnectorAuthTypeENUM.ANAPLAN_BASIC; creds: ResolvedAnaplanBasicCredentials }
  | { authType: ConnectorAuthTypeENUM.LDAP_BIND; creds: ResolvedLdapBindCredentials }
  // AdRoll OAuth2 (authorization-code): two-field runner envelope — advertisableEid lives on
  // instance.metadata (discovered from GET /api/v1/organization/get_advertisables post-exchange);
  // accessToken and refreshToken live in Vault (OAuth2 handshake-minted), but only the accessToken
  // is forwarded to the runner (the ~1-year refresh token stays svc-side — adroll-secrev P2).
  // Access tokens expire ~24 hours. Every API call also requires ?apikey={clientId}
  // (clientId stored non-secret on metadata, read by runner from the resolved envelope's metadata).
  | { authType: ConnectorAuthTypeENUM.ADROLL_OAUTH2; creds: ResolvedAdrollOAuth2Credentials }
  | { authType: ConnectorAuthTypeENUM.ONELOGIN_OAUTH2; creds: ResolvedOneloginOAuth2Credentials };

/**
 * Expected JSON stored in Vault for an S3 connector instance's SecretRef.
 */
interface S3VaultSecret {
  accessKeyId?: unknown;
  secretAccessKey?: unknown;
}

/**
 * Auth-types this endpoint will serve. Any other auth-type results in a
 * 400 — keeps the surface tight: the dispatcher on the runner-side only
 * knows these too. String literals (rather than enum values) because
 * S3_ACCESS_KEY is added to the enum by Plan C — keeping this list
 * forward-compatible avoids a build-order coupling.
 */
export const SUPPORTED_AUTH_TYPES: ReadonlySet<string> = new Set([
  'S3_ACCESS_KEY',
  ConnectorAuthTypeENUM.SFTP,
  ConnectorAuthTypeENUM.BOT_TOKEN,
  // MTLS_OAUTH2 (ADP) is intentionally ABSENT: ADP cert/key/clientSecret must
  // never leave svc, so the resolve-credentials endpoint refuses ADP (400).
  // ADP API calls go through AdpProxyService (mTLS egress proxy) instead.
  // (SEC-ADP, 2026-06-05.)
  // Phase 4: generic_http modes. The resolver dispatch below couples each to
  // vendor='generic_http' so a hypothetical future BASIC-auth Vendor X must
  // add its own arm rather than accidentally inheriting the generic_http one.
  ConnectorAuthTypeENUM.NONE,
  ConnectorAuthTypeENUM.BEARER,
  ConnectorAuthTypeENUM.BASIC,
  ConnectorAuthTypeENUM.API_KEY,
  ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS,
  ConnectorAuthTypeENUM.AZURE_BLOB_KEY,
  ConnectorAuthTypeENUM.SALESFORCE_USERPASS,
  ConnectorAuthTypeENUM.GOOGLE_OAUTH2,
  ConnectorAuthTypeENUM.OLLAMA_CONNECTION,
  ConnectorAuthTypeENUM.TWILIO,
  ConnectorAuthTypeENUM.AWS_SNS,
  ConnectorAuthTypeENUM.DISCORD_WEBHOOK,
  ConnectorAuthTypeENUM.SENDGRID_API_KEY,
  ConnectorAuthTypeENUM.SMTP,
  ConnectorAuthTypeENUM.POSTGRES_USERPASS,
  ConnectorAuthTypeENUM.MYSQL_USERPASS,
  ConnectorAuthTypeENUM.MSSQL_USERPASS,
  ConnectorAuthTypeENUM.ZENDESK_API_TOKEN,
  ConnectorAuthTypeENUM.ZENDESK_OAUTH2,
  ConnectorAuthTypeENUM.AIRTABLE_PAT,
  ConnectorAuthTypeENUM.AIRTABLE_OAUTH2,
  ConnectorAuthTypeENUM.NOTION_INTERNAL,
  ConnectorAuthTypeENUM.NOTION_OAUTH2,
  ConnectorAuthTypeENUM.GOOGLE_SERVICE_ACCOUNT,
  ConnectorAuthTypeENUM.GITHUB_PAT,
  ConnectorAuthTypeENUM.GITHUB_APP,
  ConnectorAuthTypeENUM.MICROSOFT_OAUTH2,
  ConnectorAuthTypeENUM.SNOWFLAKE_KEYPAIR,
  ConnectorAuthTypeENUM.SNOWFLAKE_PASSWORD,
  ConnectorAuthTypeENUM.DATABRICKS_PAT,
  ConnectorAuthTypeENUM.AWS_ACCESS_KEY,
  ConnectorAuthTypeENUM.KAFKA_SASL,
  ConnectorAuthTypeENUM.INTERCOM_ACCESS_TOKEN,
  ConnectorAuthTypeENUM.INTERCOM_OAUTH2,
  ConnectorAuthTypeENUM.SHOPIFY_ACCESS_TOKEN,
  ConnectorAuthTypeENUM.SHOPIFY_OAUTH2,
  ConnectorAuthTypeENUM.JIRA_API_TOKEN,
  ConnectorAuthTypeENUM.JIRA_OAUTH2,
  ConnectorAuthTypeENUM.XERO_OAUTH2,
  ConnectorAuthTypeENUM.QUICKBOOKS_OAUTH2,
  ConnectorAuthTypeENUM.LINKEDIN_OAUTH2,
  ConnectorAuthTypeENUM.ZOOM_OAUTH2,
  ConnectorAuthTypeENUM.LINEAR_API_KEY,
  ConnectorAuthTypeENUM.LINEAR_OAUTH2,
  ConnectorAuthTypeENUM.REDIS_CONNECTION,
  ConnectorAuthTypeENUM.RABBITMQ_USERPASS,
  ConnectorAuthTypeENUM.MARKETO_OAUTH2,
  ConnectorAuthTypeENUM.PAYPAL_OAUTH2,
  ConnectorAuthTypeENUM.RINGCENTRAL_OAUTH2,
  ConnectorAuthTypeENUM.PINTEREST_OAUTH2,
  ConnectorAuthTypeENUM.SFMC_OAUTH2,
  ConnectorAuthTypeENUM.PAYLOCITY_OAUTH2,
  ConnectorAuthTypeENUM.CVENT_OAUTH2,
  ConnectorAuthTypeENUM.COUPA_OAUTH2,
  ConnectorAuthTypeENUM.AZURE_COSMOS_KEY,
  // Dedicated auth types that replace the generic API_KEY arm for vendors
  // whose vault payloads don't fit the `{ apiKey }` shape. Adding them here
  // removes the UNSUPPORTED_AUTH_TYPE gate so the dispatch arms below can run.
  // Audit ref: 2026-05-29-runner-connectors-security.md [CRITICAL]
  ConnectorAuthTypeENUM.MONGODB_CONNECTION_STRING,
  ConnectorAuthTypeENUM.WOOCOMMERCE_API_KEY,
  ConnectorAuthTypeENUM.DOMO_OAUTH2,
  ConnectorAuthTypeENUM.SUGARCRM_OAUTH2,
  ConnectorAuthTypeENUM.ZOOMINFO_PKI,
  ConnectorAuthTypeENUM.ANAPLAN_BASIC,
  ConnectorAuthTypeENUM.LDAP_BIND,
  ConnectorAuthTypeENUM.ADROLL_OAUTH2,
  ConnectorAuthTypeENUM.ONELOGIN_OAUTH2,
]);

// Strip `readonly` so the SFTP materialiser can assign progressively
// without fighting the typecheck.
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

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
 * Currently serves the auth-types in `SUPPORTED_AUTH_TYPES`
 * (S3_ACCESS_KEY, SFTP); any other auth-type results in a 400 so we
 * never inadvertently expose credentials whose shape the runner-side
 * dispatcher cannot parse.
 *
 * See: meta/docs/superpowers/specs/2026-05-08-artifact-storage-design.md §6.3
 * See: meta/docs/superpowers/specs/2026-05-11-sftp-connector-design.md §3.7
 *
 * MAINTENANCE NOTE (svc-flows-runs-11): this service is large (~70 per-authType
 * materialisers in one file). The reviewed remediation calls for extracting the
 * materialisers into a registry of small `materialisers/` modules — but that is an
 * L-effort, no-functional-change restructure whose own risk note says to schedule
 * it as a DEDICATED cleanup sprint, NOT on a feature/remediation branch (the
 * validate↔resolve authType parity must not regress). The highest-value safety net
 * the restructure would add — "every SUPPORTED_AUTH_TYPES member reaches a real
 * dispatch arm, never the default throw" — is ALREADY enforced by the
 * `resolve switch exhaustiveness over SUPPORTED_AUTH_TYPES` test in
 * connectorInstanceInternal.service.spec.ts. The file split is tracked as a
 * standalone follow-up (svc-flows-runs-11-FU).
 */
@Injectable()
export class ConnectorInstanceInternalService {
  private readonly logger = new Logger(ConnectorInstanceInternalService.name);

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
    @InjectRepository(FlowRun, 'read')
    private readonly flowRunRead: Repository<FlowRun>,
  ) {}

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
    const run = await this.flowRunRead.findOne({
      where: { flowRunId },
      select: { flowRunId: true, organizationId: true },
      // `@cross-org:` marker opts this legitimate org-anchor lookup out of the
      // MissingOrgFilter dev guard: we cannot scope by organizationId here because
      // this very query is deriving it from the run. Mirrors the identical
      // bootstrap in orgVault.resolveSecretsForRun. Without it, the guard throws in
      // dev/staging and every connector-using flow run 500s at credential resolution.
      comment: '@cross-org: bootstrap lookup of org from runId (resolveCredentialsEnvelopeForRun)',
    });
    if (!run) {
      // Uniform 404 — never reveal whether the run or the instance was the miss.
      throw new NotFoundException(`Run ${flowRunId} not found`);
    }
    return this.resolveCredentialsEnvelope(connectorInstanceId, run.organizationId);
  }

  /**
   * Resolve credentials and return them in a tagged `{ authType, creds }`
   * envelope. The runner-side dispatcher branches on `authType` to pick
   * the right parser. New auth-types extend `SUPPORTED_AUTH_TYPES` and
   * the inner switch below.
   */
  async resolveCredentialsEnvelope(connectorInstanceId: string, organizationId: string): Promise<ResolvedConnectorCredentialsEnvelope> {
    // G2 IDOR fix: scope the lookup by organizationId. Previously this resolved
    // by connectorInstanceId alone, so a caller (a compromised runner, or anyone
    // holding a leaked SVC_INTERNAL_TOKEN) could resolve ANY org's Vault-backed
    // credentials by id. The org is supplied by the caller's RUN context (the
    // runner endpoint derives it from X-KF-Run-Id; the trigger-poll + loadOptions
    // callers pass their own org) — never from the instance itself. A
    // cross-org id now misses the predicate and 404s instead of leaking creds.
    // (Also closes the find-by-PK-on-a-tenant-table anti-pattern that trips
    // MissingOrgFilterError in dev.)
    const instance = await this.instanceRead.findOne({
      where: { connectorInstanceId, organizationId },
      relations: {
        connector: true,
      },
    });

    if (!instance) {
      throw new NotFoundException(`ConnectorInstance ${connectorInstanceId} not found`);
    }

    if (!instance.enabled) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} is disabled`);
    }

    // Phase 4: read instance.authType first (multi-auth path), fall back to
    // connector.authType (single-auth back-compat). Both single-auth instances
    // ship with instance.authType === null so behavior is unchanged.
    const authType: ConnectorAuthTypeENUM | undefined = instance.authType ?? instance.connector?.authType;
    const vendor = instance.connector?.vendor;

    if (!authType || !SUPPORTED_AUTH_TYPES.has(authType)) {
      this.logger.warn(`ConnectorInstanceInternalService: refused credential resolution for unsupported authType='${authType}' connectorInstanceId=${connectorInstanceId}`);
      throw new BadRequestException(`Credential resolution is not supported for connector authType='${authType}'`);
    }

    // Phase 4 fast-path: generic_http with authType=NONE is a vault-less
    // configuration (instance has secretRefId=null by construction). Return
    // an empty creds envelope without round-tripping Vault. This is the only
    // arm where secretRefId is permitted to be null.
    if (vendor === 'generic_http' && authType === ConnectorAuthTypeENUM.NONE) {
      return { vendor: 'generic_http', authType: ConnectorAuthTypeENUM.NONE, creds: {} };
    }

    // Phase 1 (standalone-component credential migration): OLLAMA_CONNECTION
    // is the only non-generic_http authType whose envelope has no Vault
    // payload — baseUrl lives entirely on instance.metadata. Short-circuit
    // before the SecretRef lookup just like the generic_http NONE arm above.
    if (authType === ConnectorAuthTypeENUM.OLLAMA_CONNECTION) {
      const creds = this.materialiseOllama(connectorInstanceId, instance);
      return { authType: ConnectorAuthTypeENUM.OLLAMA_CONNECTION, creds };
    }

    // MCP server NONE: serverUrl lives on metadata, no Vault needed.
    if (vendor === 'mcp' && authType === ConnectorAuthTypeENUM.NONE) {
      const serverUrl = readMetadataString(instance.metadata, 'serverUrl');
      if (!serverUrl) {
        throw new BadRequestException(`MCP ConnectorInstance ${connectorInstanceId} missing serverUrl in metadata`);
      }
      return { vendor: 'mcp', authType: ConnectorAuthTypeENUM.NONE, creds: { serverUrl } };
    }

    if (!instance.secretRefId) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} has no associated SecretRef — cannot resolve credentials`);
    }

    // Resolve the SecretRef. Include organizationId in the predicate even
    // though secretRefId is a PK — the dev MissingOrgFilterError guard requires
    // every tenant-scoped query to scope by orgId (defense-in-depth so a stale
    // / cross-org id can never leak a secret).
    // Filter `isActive: true` so a soft-deleted / rotated-out SecretRef can
    // never be decrypted for a run (H3). This matches SecretRefService.resolve()
    // semantics — an inactive ref is treated as not-found.
    const secretRef = await this.secretRefRead.findOne({
      where: { secretRefId: instance.secretRefId, organizationId: instance.organizationId, isActive: true },
    });
    if (!secretRef) {
      throw new NotFoundException(`SecretRef ${instance.secretRefId} for ConnectorInstance ${connectorInstanceId} not found`);
    }

    // Decrypt from Vault — Phase-aware: routes through SecretRefService.resolve()
    // which handles both Phase 1 (plaintext KV read) and Phase 2 (Transit-wrapped
    // DEK + AES-GCM). Calling vault.read() directly would return ciphertext for
    // Phase-2 orgs, causing JSON.parse to throw "is not valid JSON" (XC-secrets-F1).
    let rawValue: string;
    try {
      rawValue = await this.secretRefService.resolve(instance.organizationId, instance.secretRefId, 'runner-credential-resolver');
    } catch (err) {
      // Log a category string + error class/status (never err.message — the Vault
      // client may embed a response body or token in its message string and
      // KFLogger key-redaction does NOT scrub message text; XC-secrets-F5).
      const errClass = err instanceof Error ? err.constructor.name : 'UnknownError';
      this.logger.error('Failed to read Vault secret for ConnectorInstance', { connectorInstanceId, errClass });
      throw err;
    }

    // Parse Vault JSON (common — each auth-type does its own shape check below)
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawValue) as Record<string, unknown>;
    } catch {
      throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is not valid JSON`);
    }

    // Phase 4: generic_http dispatch BEFORE the legacy authType switch.
    // Each mode has its own materialiser; the envelope arm tags with
    // vendor='generic_http' so the runner branch is unambiguous.
    if (vendor === 'generic_http') {
      switch (authType) {
        case ConnectorAuthTypeENUM.BEARER:
          return {
            vendor: 'generic_http',
            authType: ConnectorAuthTypeENUM.BEARER,
            creds: this.materialiseGenericHttpBearer(connectorInstanceId, parsed),
          };
        case ConnectorAuthTypeENUM.BASIC:
          return {
            vendor: 'generic_http',
            authType: ConnectorAuthTypeENUM.BASIC,
            creds: this.materialiseGenericHttpBasic(connectorInstanceId, parsed),
          };
        case ConnectorAuthTypeENUM.API_KEY:
          return {
            vendor: 'generic_http',
            authType: ConnectorAuthTypeENUM.API_KEY,
            creds: this.materialiseGenericHttpApiKey(connectorInstanceId, instance, parsed),
          };
        case ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS:
          return {
            vendor: 'generic_http',
            authType: ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS,
            creds: await this.materialiseGenericHttpOAuth2(connectorInstanceId, instance, parsed),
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
        return { vendor: 'mcp', authType: ConnectorAuthTypeENUM.BEARER, creds: { serverUrl, token } };
      }
      throw new BadRequestException(`MCP connector does not support authType='${authType}'`);
    }

    // Legacy authType dispatch. Converted from a ~70-arm `if`-ladder to a
    // `switch` (Task 1.1 / W12) so the set of handled authTypes is grouped and a
    // newly-added authType is an obvious, lint-visible gap rather than a silent
    // fall-through to the `default` throw. The `default` cannot narrow to `never`
    // because `ConnectorAuthTypeENUM` has members that are intentionally NOT
    // resolvable here (they're gated out by `SUPPORTED_AUTH_TYPES` above), so it
    // throws the same "unsupported" error the old unreachable tail did.
    switch (authType) {
      case ConnectorAuthTypeENUM.S3_ACCESS_KEY:
        return { authType: 'S3_ACCESS_KEY', creds: this.materialiseS3(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.SFTP:
        return { authType: ConnectorAuthTypeENUM.SFTP, creds: this.materialiseSftp(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.BOT_TOKEN:
        return { authType: ConnectorAuthTypeENUM.BOT_TOKEN, creds: this.materialiseSlack(connectorInstanceId, parsed) };

      // MTLS_OAUTH2 (ADP) has no arm: it's gated out by SUPPORTED_AUTH_TYPES
      // above and served by AdpProxyService instead (cert/key/secret stay in
      // svc). A request that somehow reaches here falls through to the
      // `default` 400.

      case ConnectorAuthTypeENUM.API_KEY:
        // Jobvite stores both apiKey and apiSecret in Vault. Intercept before
        // the generic API_KEY arm so apiSecret is not silently dropped.
        if (vendor === 'jobvite') {
          return { vendor: 'jobvite', authType: ConnectorAuthTypeENUM.API_KEY, creds: this.materialiseJobvite(connectorInstanceId, parsed) };
        }
        // Trello stores apiKey + token in Vault (both password-typed).
        // The generic arm drops token; intercept before fallthrough.
        if (vendor === 'trello') {
          return { vendor: 'trello', authType: ConnectorAuthTypeENUM.API_KEY, creds: this.materialiseTrello(connectorInstanceId, parsed) };
        }
        // Copper stores apiKey in Vault; email is non-secret metadata.
        // Generic arm drops email, which is required for X-PW-UserEmail header.
        if (vendor === 'copper') {
          return { vendor: 'copper', authType: ConnectorAuthTypeENUM.API_KEY, creds: this.materialiseCopper(connectorInstanceId, instance, parsed) };
        }
        // ConnectWise stores clientId/publicKey/privateKey in Vault; companyId
        // and siteUrl are non-secret metadata. Generic arm drops all metadata fields.
        if (vendor === 'connectwise') {
          return { vendor: 'connectwise', authType: ConnectorAuthTypeENUM.API_KEY, creds: this.materialiseConnectwise(connectorInstanceId, instance, parsed) };
        }
        // Contentful stores accessToken in Vault; spaceId is non-secret metadata.
        // Generic arm drops spaceId; intercept before fallthrough.
        if (vendor === 'contentful') {
          return { vendor: 'contentful', authType: ConnectorAuthTypeENUM.API_KEY, creds: this.materialiseContentful(connectorInstanceId, instance, parsed) };
        }
        // Sentry stores authToken in Vault; organization is non-secret metadata.
        // Generic arm drops organization; intercept before fallthrough.
        if (vendor === 'sentry') {
          return { vendor: 'sentry', authType: ConnectorAuthTypeENUM.API_KEY, creds: this.materialiseSentry(connectorInstanceId, instance, parsed) };
        }
        // Splunk stores token in Vault; baseUrl is non-secret metadata.
        // baseUrl is SSRF-validated at validate time (enforceSchemaRegisteredUrlSsrfGuard).
        // Generic arm drops baseUrl; intercept before fallthrough.
        if (vendor === 'splunk') {
          return { vendor: 'splunk', authType: ConnectorAuthTypeENUM.API_KEY, creds: this.materialiseSplunk(connectorInstanceId, instance, parsed) };
        }
        // Zoho CRM / Books / Desk: Self-Client refresh-token. refreshToken + clientSecret
        // in Vault; clientId + dataCenter in metadata. svc mints the accessToken JIT.
        // Intercept before the generic arm so apiDomain + org context are not dropped.
        if (vendor === 'zoho-crm' || vendor === 'zoho-books' || vendor === 'zoho-desk') {
          return { vendor, authType: ConnectorAuthTypeENUM.API_KEY, creds: await this.materialiseZoho(vendor, connectorInstanceId, instance, parsed) };
        }
        // Generic vendor-arm dispatch — generic_http already returned above.
        return { authType: ConnectorAuthTypeENUM.API_KEY, creds: this.materialiseApiKey(connectorInstanceId, parsed) };

      case ConnectorAuthTypeENUM.MONGODB_CONNECTION_STRING:
        // MongoDB stores the full connection URI as a single password-typed field
        // ('connectionString') in Vault, with an optional database override in metadata.
        // Audit ref: 2026-05-29-runner-connectors-security.md [CRITICAL]
        return { authType: ConnectorAuthTypeENUM.MONGODB_CONNECTION_STRING, creds: this.materialiseMongoDb(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.WOOCOMMERCE_API_KEY:
        // WooCommerce stores consumerKey + consumerSecret in Vault; storeUrl in metadata.
        // Audit ref: 2026-05-29-runner-connectors-security.md [CRITICAL]
        return { authType: ConnectorAuthTypeENUM.WOOCOMMERCE_API_KEY, creds: this.materialiseWoocommerce(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.AZURE_BLOB_KEY:
        return { authType: ConnectorAuthTypeENUM.AZURE_BLOB_KEY, creds: this.materialiseAzureBlob(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.SALESFORCE_USERPASS:
        return { authType: ConnectorAuthTypeENUM.SALESFORCE_USERPASS, creds: this.materialiseSalesforce(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.GOOGLE_OAUTH2:
        return { authType: ConnectorAuthTypeENUM.GOOGLE_OAUTH2, creds: await this.materialiseGoogleOAuth2(connectorInstanceId, instance, parsed, secretRef) };

      case ConnectorAuthTypeENUM.TWILIO:
        return { authType: ConnectorAuthTypeENUM.TWILIO, creds: this.materialiseTwilio(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.AWS_SNS:
        return { authType: ConnectorAuthTypeENUM.AWS_SNS, creds: this.materialiseAwsSns(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.DISCORD_WEBHOOK:
        return { authType: ConnectorAuthTypeENUM.DISCORD_WEBHOOK, creds: this.materialiseDiscordWebhook(connectorInstanceId, parsed) };

      case ConnectorAuthTypeENUM.SENDGRID_API_KEY:
        return { authType: ConnectorAuthTypeENUM.SENDGRID_API_KEY, creds: this.materialiseSendgrid(connectorInstanceId, parsed) };

      case ConnectorAuthTypeENUM.SMTP:
        return { authType: ConnectorAuthTypeENUM.SMTP, creds: this.materialiseSmtp(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.POSTGRES_USERPASS:
        return { authType: ConnectorAuthTypeENUM.POSTGRES_USERPASS, creds: this.materialisePostgres(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.MYSQL_USERPASS:
        return { authType: ConnectorAuthTypeENUM.MYSQL_USERPASS, creds: this.materialiseMysql(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.MSSQL_USERPASS:
        return { authType: ConnectorAuthTypeENUM.MSSQL_USERPASS, creds: this.materialiseMssql(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.GOOGLE_SERVICE_ACCOUNT:
        return { authType: ConnectorAuthTypeENUM.GOOGLE_SERVICE_ACCOUNT, creds: this.materialiseGoogleServiceAccount(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.ZENDESK_API_TOKEN:
        return { authType: ConnectorAuthTypeENUM.ZENDESK_API_TOKEN, creds: this.materialiseZendesk(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.ZENDESK_OAUTH2:
        return { authType: ConnectorAuthTypeENUM.ZENDESK_OAUTH2, creds: this.materialiseZendeskOAuth2(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.AIRTABLE_PAT:
        return { authType: ConnectorAuthTypeENUM.AIRTABLE_PAT, creds: this.materialiseAirtablePat(connectorInstanceId, parsed) };

      case ConnectorAuthTypeENUM.AIRTABLE_OAUTH2:
        return { authType: ConnectorAuthTypeENUM.AIRTABLE_OAUTH2, creds: this.materialiseAirtableOAuth2(connectorInstanceId, parsed) };

      case ConnectorAuthTypeENUM.NOTION_INTERNAL:
        return { authType: ConnectorAuthTypeENUM.NOTION_INTERNAL, creds: this.materialiseNotionInternal(connectorInstanceId, parsed) };

      case ConnectorAuthTypeENUM.NOTION_OAUTH2:
        return { authType: ConnectorAuthTypeENUM.NOTION_OAUTH2, creds: this.materialiseNotionOAuth2(connectorInstanceId, parsed) };

      case ConnectorAuthTypeENUM.GITHUB_PAT:
        return { authType: ConnectorAuthTypeENUM.GITHUB_PAT, creds: this.materialiseGitHubPat(connectorInstanceId, parsed) };

      case ConnectorAuthTypeENUM.GITHUB_APP:
        return { authType: ConnectorAuthTypeENUM.GITHUB_APP, creds: this.materialiseGitHubApp(connectorInstanceId, parsed, instance) };

      case ConnectorAuthTypeENUM.MICROSOFT_OAUTH2:
        return { authType: ConnectorAuthTypeENUM.MICROSOFT_OAUTH2, creds: await this.materialiseMicrosoftOAuth2(connectorInstanceId, instance, parsed, secretRef, vendor) };

      case ConnectorAuthTypeENUM.SNOWFLAKE_KEYPAIR:
        return { authType: ConnectorAuthTypeENUM.SNOWFLAKE_KEYPAIR, creds: this.materialiseSnowflakeKeypair(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.SNOWFLAKE_PASSWORD:
        return { authType: ConnectorAuthTypeENUM.SNOWFLAKE_PASSWORD, creds: this.materialiseSnowflakePassword(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.DATABRICKS_PAT:
        return { authType: ConnectorAuthTypeENUM.DATABRICKS_PAT, creds: this.materialiseDatabricks(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.AWS_ACCESS_KEY:
        return { authType: ConnectorAuthTypeENUM.AWS_ACCESS_KEY, creds: this.materialiseAwsAccessKey(connectorInstanceId, instance, parsed, vendor) };

      case ConnectorAuthTypeENUM.KAFKA_SASL:
        return { authType: ConnectorAuthTypeENUM.KAFKA_SASL, creds: this.materialiseKafkaSasl(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.INTERCOM_ACCESS_TOKEN:
        return { authType: ConnectorAuthTypeENUM.INTERCOM_ACCESS_TOKEN, creds: this.materialiseIntercomAccessToken(connectorInstanceId, parsed) };

      case ConnectorAuthTypeENUM.INTERCOM_OAUTH2:
        return { authType: ConnectorAuthTypeENUM.INTERCOM_OAUTH2, creds: this.materialiseIntercomOAuth2(connectorInstanceId, parsed) };

      case ConnectorAuthTypeENUM.SHOPIFY_ACCESS_TOKEN:
        return { authType: ConnectorAuthTypeENUM.SHOPIFY_ACCESS_TOKEN, creds: this.materialiseShopifyAccessToken(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.SHOPIFY_OAUTH2:
        return { authType: ConnectorAuthTypeENUM.SHOPIFY_OAUTH2, creds: this.materialiseShopifyOAuth2(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.JIRA_API_TOKEN:
        return { authType: ConnectorAuthTypeENUM.JIRA_API_TOKEN, creds: this.materialiseJiraApiToken(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.JIRA_OAUTH2:
        return { authType: ConnectorAuthTypeENUM.JIRA_OAUTH2, creds: await this.materialiseJiraOAuth2(connectorInstanceId, instance, parsed, secretRef) };

      case ConnectorAuthTypeENUM.XERO_OAUTH2:
        return { authType: ConnectorAuthTypeENUM.XERO_OAUTH2, creds: await this.materialiseXeroOAuth2(connectorInstanceId, instance, parsed, secretRef) };

      case ConnectorAuthTypeENUM.QUICKBOOKS_OAUTH2:
        return { authType: ConnectorAuthTypeENUM.QUICKBOOKS_OAUTH2, creds: await this.materialiseQuickbooksOAuth2(connectorInstanceId, instance, parsed, secretRef) };

      case ConnectorAuthTypeENUM.LINKEDIN_OAUTH2:
        return { authType: ConnectorAuthTypeENUM.LINKEDIN_OAUTH2, creds: this.materialiseLinkedinOAuth2(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.ZOOM_OAUTH2:
        return { authType: ConnectorAuthTypeENUM.ZOOM_OAUTH2, creds: await this.materialiseZoomOAuth2(connectorInstanceId, instance, parsed, secretRef) };

      case ConnectorAuthTypeENUM.LINEAR_API_KEY:
        return { authType: ConnectorAuthTypeENUM.LINEAR_API_KEY, creds: this.materialiseLinearApiKey(connectorInstanceId, parsed) };

      case ConnectorAuthTypeENUM.LINEAR_OAUTH2:
        return { authType: ConnectorAuthTypeENUM.LINEAR_OAUTH2, creds: this.materialiseLinearOAuth2(connectorInstanceId, parsed) };

      case ConnectorAuthTypeENUM.REDIS_CONNECTION:
        return { authType: ConnectorAuthTypeENUM.REDIS_CONNECTION, creds: this.materialiseRedisConnection(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.RABBITMQ_USERPASS:
        return { authType: ConnectorAuthTypeENUM.RABBITMQ_USERPASS, creds: this.materialiseRabbitMqUserpass(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.MARKETO_OAUTH2:
        return { authType: ConnectorAuthTypeENUM.MARKETO_OAUTH2, creds: await this.materialiseMarketoOAuth2(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.PAYPAL_OAUTH2:
        return { authType: ConnectorAuthTypeENUM.PAYPAL_OAUTH2, creds: await this.materialisePaypalOAuth2(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.RINGCENTRAL_OAUTH2:
        return { authType: ConnectorAuthTypeENUM.RINGCENTRAL_OAUTH2, creds: this.materialiseRingcentralOAuth2(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.PINTEREST_OAUTH2:
        return { authType: ConnectorAuthTypeENUM.PINTEREST_OAUTH2, creds: this.materialisePinterestOAuth2(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.SFMC_OAUTH2:
        return { authType: ConnectorAuthTypeENUM.SFMC_OAUTH2, creds: await this.materialiseSfmcOAuth2(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.PAYLOCITY_OAUTH2:
        return { authType: ConnectorAuthTypeENUM.PAYLOCITY_OAUTH2, creds: await this.materialisePaylocityOAuth2(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.CVENT_OAUTH2:
        return { authType: ConnectorAuthTypeENUM.CVENT_OAUTH2, creds: await this.materialiseCventOAuth2(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.COUPA_OAUTH2:
        return { authType: ConnectorAuthTypeENUM.COUPA_OAUTH2, creds: await this.materialiseCoupaOAuth2(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.AZURE_COSMOS_KEY:
        return { authType: ConnectorAuthTypeENUM.AZURE_COSMOS_KEY, creds: this.materialiseAzureCosmos(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.DOMO_OAUTH2:
        return { authType: ConnectorAuthTypeENUM.DOMO_OAUTH2, creds: await this.materialiseDomoOAuth2(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.SUGARCRM_OAUTH2:
        return { authType: ConnectorAuthTypeENUM.SUGARCRM_OAUTH2, creds: await this.materialiseSugarcrmOAuth2(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.ZOOMINFO_PKI:
        return { authType: ConnectorAuthTypeENUM.ZOOMINFO_PKI, creds: await this.materialiseZoominfoPki(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.ANAPLAN_BASIC:
        return { authType: ConnectorAuthTypeENUM.ANAPLAN_BASIC, creds: await this.materialiseAnaplanBasic(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.LDAP_BIND:
        // LDAP simple bind: url + bindDN from metadata; bindPassword from Vault.
        // No JIT token mint — bindPassword reaches the runner directly.
        return { authType: ConnectorAuthTypeENUM.LDAP_BIND, creds: this.materialiseLdapBind(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.ADROLL_OAUTH2:
        return { authType: ConnectorAuthTypeENUM.ADROLL_OAUTH2, creds: this.materialiseAdrollOAuth2(connectorInstanceId, instance, parsed) };

      case ConnectorAuthTypeENUM.ONELOGIN_OAUTH2:
        return { authType: ConnectorAuthTypeENUM.ONELOGIN_OAUTH2, creds: await this.materialiseOneloginOAuth2(connectorInstanceId, instance, parsed) };

      default:
        // Unreachable in practice: SUPPORTED_AUTH_TYPES gate above keeps us in a
        // handled case. A newly-added-but-unwired authType lands here instead of
        // silently leaking — same error as the old unreachable tail.
        throw new BadRequestException(`Credential resolution is not supported for connector authType='${authType}'`);
    }
  }

  private materialiseS3(connectorInstanceId: string, instance: ConnectorInstance, parsed: S3VaultSecret): ResolvedS3Credentials {
    // Post-Task-3: schema-driven `splitCredsByClassification` puts secret-typed
    // fields (password/file/pem) in vault and everything else in metadata. The
    // two objects are disjoint by construction, so a single merged view lets
    // each field be read from wherever the classifier placed it. Vault wins on
    // any (defensive) overlap so a regression that double-stores a secret can
    // never leak the metadata copy.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...(parsed as Record<string, unknown>) };

    if (typeof merged.accessKeyId !== 'string' || !merged.accessKeyId) {
      throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing accessKeyId`);
    }
    if (typeof merged.secretAccessKey !== 'string' || !merged.secretAccessKey) {
      throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing secretAccessKey`);
    }
    if (typeof merged.region !== 'string' || !merged.region) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.region is missing or not a string`);
    }
    if (typeof merged.bucket !== 'string' || !merged.bucket) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.bucket is missing or not a string`);
    }

    const result: ResolvedS3Credentials = {
      accessKeyId: merged.accessKeyId,
      secretAccessKey: merged.secretAccessKey,
      region: merged.region,
      bucket: merged.bucket,
    };

    if (typeof merged.endpoint === 'string' && merged.endpoint) {
      return { ...result, endpoint: merged.endpoint };
    }

    return result;
  }

  private materialiseOllama(connectorInstanceId: string, instance: ConnectorInstance): ResolvedOllamaCredentials {
    const meta = (instance.metadata ?? {}) as { baseUrl?: unknown };
    if (typeof meta.baseUrl !== 'string' || !meta.baseUrl) {
      throw new BadRequestException(`Ollama ConnectorInstance ${connectorInstanceId} metadata.baseUrl is missing or not a string`);
    }
    return { baseUrl: meta.baseUrl };
  }

  private materialiseSlack(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedSlackCredentials {
    const botToken = parsed.botToken;
    if (typeof botToken !== 'string' || !botToken) {
      throw new BadRequestException(`Slack vault secret for ConnectorInstance ${connectorInstanceId} is missing botToken`);
    }
    return { botToken };
  }

  private materialiseGoogleServiceAccount(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedGoogleServiceAccountCredentials {
    // projectId + location are type=text in the credential schema → instance.metadata.
    // serviceAccountJson is type=file in the credential schema → Vault payload (parsed).
    // Merge defensively; Vault wins on collision so a regression that double-stores
    // the JSON can't leak the metadata copy.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
    if (typeof merged.projectId !== 'string' || !merged.projectId) {
      throw new BadRequestException(`GCS ConnectorInstance ${connectorInstanceId} is missing projectId on metadata`);
    }
    if (typeof merged.serviceAccountJson !== 'string' || !merged.serviceAccountJson) {
      throw new BadRequestException(`GCS vault secret for ConnectorInstance ${connectorInstanceId} is missing serviceAccountJson`);
    }
    const result: ResolvedGoogleServiceAccountCredentials = {
      projectId: merged.projectId,
      serviceAccountJson: merged.serviceAccountJson,
    };
    return typeof merged.location === 'string' && merged.location ? { ...result, location: merged.location } : result;
  }

  private materialiseZendesk(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedZendeskApiTokenCredentials {
    // subdomain + email are type=text in the credential schema → instance.metadata.
    // apiToken is type=password → Vault payload (parsed).
    // Merge defensively; Vault wins on collision so a regression that double-stores
    // the token can't leak the metadata copy.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
    if (typeof merged.subdomain !== 'string' || !merged.subdomain) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} is missing subdomain on metadata`);
    }
    if (typeof merged.email !== 'string' || !merged.email) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} is missing email on metadata`);
    }
    if (typeof merged.apiToken !== 'string' || !merged.apiToken) {
      throw new BadRequestException(`Zendesk vault secret for ConnectorInstance ${connectorInstanceId} is missing apiToken`);
    }
    return { subdomain: merged.subdomain, email: merged.email, apiToken: merged.apiToken };
  }

  private materialiseZendeskOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedZendeskOAuth2Credentials {
    // subdomain is type=text in the credential schema → instance.metadata.
    // accessToken is type=password (handshake-minted) → Vault payload (parsed).
    // Merge defensively; Vault wins on collision so a regression that double-stores
    // the token can't leak the metadata copy.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
    if (typeof merged.subdomain !== 'string' || !merged.subdomain) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} is missing subdomain on metadata`);
    }
    if (typeof merged.accessToken !== 'string' || !merged.accessToken) {
      throw new BadRequestException(`Zendesk OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
    }
    return { subdomain: merged.subdomain, accessToken: merged.accessToken };
  }

  private materialiseAirtablePat(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedAirtablePatCredentials {
    // The token is type=password → lives entirely in Vault payload (parsed).
    // No metadata split for AIRTABLE_PAT — single-field pure-Vault envelope.
    if (typeof parsed.token !== 'string' || !parsed.token) {
      throw new BadRequestException(`Airtable PAT vault secret for ConnectorInstance ${connectorInstanceId} is missing token`);
    }
    return { token: parsed.token };
  }

  private materialiseAirtableOAuth2(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedAirtableOAuth2Credentials {
    // Both accessToken and refreshToken are type=password → Vault payload (parsed).
    // Airtable PKCE OAuth2 handshake stores both tokens in the SecretRef Vault payload.
    if (typeof parsed.accessToken !== 'string' || !parsed.accessToken) {
      throw new BadRequestException(`Airtable OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
    }
    if (typeof parsed.refreshToken !== 'string' || !parsed.refreshToken) {
      throw new BadRequestException(`Airtable OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing refreshToken`);
    }
    return { accessToken: parsed.accessToken, refreshToken: parsed.refreshToken };
  }

  private materialiseNotionInternal(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedNotionInternalCredentials {
    // The token (secret_* or ntn_*) lives entirely in Vault — single-field
    // pure-Vault envelope. No metadata split needed.
    if (typeof parsed.token !== 'string' || !parsed.token) {
      throw new BadRequestException(`Notion internal token vault secret for ConnectorInstance ${connectorInstanceId} is missing token`);
    }
    return { token: parsed.token };
  }

  private materialiseNotionOAuth2(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedNotionOAuth2Credentials {
    // The accessToken lives entirely in Vault — produced by the Notion OAuth2
    // handshake. No refresh token — Notion tokens are permanent until revoked.
    if (typeof parsed.accessToken !== 'string' || !parsed.accessToken) {
      throw new BadRequestException(`Notion OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
    }
    return { accessToken: parsed.accessToken };
  }

  private materialiseIntercomAccessToken(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedIntercomAccessTokenCredentials {
    // The accessToken is type=password → lives entirely in Vault.
    // Single-field pure-Vault envelope — no metadata split needed for Intercom
    // personal access tokens. Tokens are permanent until revoked from the
    // Intercom Developer Hub.
    if (typeof parsed.accessToken !== 'string' || !parsed.accessToken) {
      throw new BadRequestException(`Intercom access token vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
    }
    return { accessToken: parsed.accessToken };
  }

  private materialiseIntercomOAuth2(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedIntercomOAuth2Credentials {
    // The accessToken lives entirely in Vault — produced by the Intercom OAuth2
    // handshake. No refresh token — Intercom OAuth2 tokens are permanent until
    // revoked. Single-field pure-Vault envelope; no metadata split needed.
    if (typeof parsed.accessToken !== 'string' || !parsed.accessToken) {
      throw new BadRequestException(`Intercom OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
    }
    return { accessToken: parsed.accessToken };
  }

  private materialiseShopifyAccessToken(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedShopifyAccessTokenCredentials {
    // shop is type=text → lives on instance.metadata (written at canvas form save).
    // accessToken is type=password → lives in Vault (parsed).
    // Merge defensively; Vault wins on any collision so a regression that
    // double-stores the token can't leak the metadata copy.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
    if (typeof merged.shop !== 'string' || !merged.shop) {
      throw new BadRequestException(`Shopify ConnectorInstance ${connectorInstanceId} is missing shop on metadata`);
    }
    if (typeof merged.accessToken !== 'string' || !merged.accessToken) {
      throw new BadRequestException(`Shopify access token vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
    }
    return { shop: merged.shop, accessToken: merged.accessToken };
  }

  private materialiseShopifyOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedShopifyOAuth2Credentials {
    // shop is non-secret → lives on instance.metadata (written at OAuth callback).
    // accessToken is the OAuth-minted permanent token → Vault payload (parsed).
    // No refresh token — Shopify OAuth2 tokens are permanent until revoked.
    // Merge defensively; Vault wins on any collision.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
    if (typeof merged.shop !== 'string' || !merged.shop) {
      throw new BadRequestException(`Shopify OAuth2 ConnectorInstance ${connectorInstanceId} is missing shop on metadata`);
    }
    if (typeof merged.accessToken !== 'string' || !merged.accessToken) {
      throw new BadRequestException(`Shopify OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
    }
    return { shop: merged.shop, accessToken: merged.accessToken };
  }

  private materialiseJiraApiToken(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedJiraApiTokenCredentials {
    // domain (type=text) and email (type=text) land on instance.metadata (non-secret).
    // apiToken (type=password) lives in Vault. Merge defensively; Vault wins on
    // any collision so a regression that double-stores the token can't leak the
    // metadata copy.
    const schema = this.connectorRegistry.tryGetSchema('jira');
    if (!schema) {
      throw new BadRequestException('No credential schema registered for vendor "jira"');
    }
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
    const require = (key: string) => requireFieldFromMerged(connectorInstanceId, schema, merged, key);
    return {
      domain: require('domain'),
      email: require('email'),
      apiToken: require('apiToken'),
    };
  }

  /**
   * Jira OAuth2 (JIRA_OAUTH2) materialiser.
   *
   * Refreshes the access token svc-side using the deployment-wide Jira OAuth
   * client credentials (env: JIRA_OAUTH_CLIENT_ID / JIRA_OAUTH_CLIENT_SECRET).
   * Atlassian rotates the refresh token on each refresh — the new refreshToken
   * is written back to Vault so the rolling chain is never broken.
   *
   * Best-effort Vault write: a write failure is logged as WARN but does NOT fail
   * the run — the in-memory token is valid and the next resolve simply refreshes
   * again. Concurrency: two simultaneous runs may both refresh and write
   * (last-write-wins). Atlassian's reuse grace window keeps the losing run's
   * refresh token valid for a short period.
   *
   * Falls back to the stored token without refreshing when the deployment does
   * not have JIRA_OAUTH_CLIENT_ID/JIRA_OAUTH_CLIENT_SECRET configured — this
   * preserves backward compatibility for self-hosted deployments using a
   * different OAuth app model.
   */
  private async materialiseJiraOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, secretRef: SecretRef): Promise<ResolvedJiraOAuth2Credentials> {
    // cloudId is non-secret → lives on instance.metadata (written by the OAuth callback
    // after fetching accessible-resources). accessToken and refreshToken (type=password)
    // live in Vault. Merge defensively; Vault wins on any collision.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
    if (typeof merged.cloudId !== 'string' || !merged.cloudId) {
      throw new BadRequestException(`Jira OAuth2 ConnectorInstance ${connectorInstanceId} is missing cloudId on metadata`);
    }
    if (typeof merged.accessToken !== 'string' || !merged.accessToken) {
      throw new BadRequestException(`Jira OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
    }
    if (typeof merged.refreshToken !== 'string' || !merged.refreshToken) {
      throw new BadRequestException(`Jira OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing refreshToken`);
    }

    const clientId = process.env['JIRA_OAUTH_CLIENT_ID'];
    const clientSecret = process.env['JIRA_OAUTH_CLIENT_SECRET'];

    if (!clientId || !clientSecret) {
      // Deployment is not configured for server-side Jira OAuth refresh — return
      // the stored tokens as-is (backward-compatible for deployments that use a
      // different OAuth app model or have not yet set the env vars).
      this.logger.warn(`Jira token refresh skipped for ConnectorInstance ${connectorInstanceId}: JIRA_OAUTH_CLIENT_ID/JIRA_OAUTH_CLIENT_SECRET not configured — serving stored token (may be stale)`);
      return { cloudId: merged.cloudId, accessToken: merged.accessToken, refreshToken: merged.refreshToken };
    }

    const refreshed = await this.jiraToken.refresh({ clientId, clientSecret, refreshToken: merged.refreshToken });
    const accessTokenExpiresAt = Date.now() + refreshed.expiresInSec * 1000;

    // Persist the new accessToken and (possibly rotated) refreshToken back to
    // Vault so the rolling chain is never broken. Best-effort — a write failure
    // must NOT fail the run; the in-memory token is valid.
    const updatedSecret: Record<string, unknown> = {
      ...parsed,
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken,
      accessTokenExpiresAt,
    };
    try {
      // Phase-aware write-back: routes through SecretRefService.update() so a
      // Phase-2 org re-encrypts under the DEK+KEK chain instead of writing
      // plaintext (W0.12 — write-side mirror of XC-secrets-F1).
      await this.secretRefService.update(instance.organizationId, secretRef.secretRefId, { value: JSON.stringify(updatedSecret) }, 'system-oauth-refresh');
    } catch (err) {
      this.logger.warn(`Jira token refresh persisted-write failed for ConnectorInstance ${connectorInstanceId} (continuing with in-memory token): ${(err as Error).message}`);
    }

    return { cloudId: merged.cloudId, accessToken: refreshed.accessToken, refreshToken: refreshed.refreshToken };
  }

  /**
   * Xero OAuth2 (XERO_OAUTH2) materialiser.
   *
   * Refreshes the access token svc-side using the deployment-wide Xero OAuth
   * client credentials (env: XERO_OAUTH_CLIENT_ID / XERO_OAUTH_CLIENT_SECRET).
   * Xero rotates the refresh token on each refresh (60-day rolling, single-use)
   * — the new refreshToken is written back to Vault so the rolling chain is
   * never broken. Same best-effort write + concurrency semantics as
   * materialiseMicrosoftOAuth2.
   */
  private async materialiseXeroOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, secretRef: SecretRef): Promise<ResolvedXeroOAuth2Credentials> {
    // tenantId is non-secret → lives on instance.metadata (written by the OAuth callback
    // after calling GET /connections). accessToken and refreshToken (type=password)
    // live in Vault. Merge defensively; Vault wins on any collision.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
    if (typeof merged.tenantId !== 'string' || !merged.tenantId) {
      throw new BadRequestException(`Xero OAuth2 ConnectorInstance ${connectorInstanceId} is missing tenantId on metadata`);
    }
    if (typeof merged.accessToken !== 'string' || !merged.accessToken) {
      throw new BadRequestException(`Xero OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
    }
    if (typeof merged.refreshToken !== 'string' || !merged.refreshToken) {
      throw new BadRequestException(`Xero OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing refreshToken`);
    }

    const clientId = process.env['XERO_OAUTH_CLIENT_ID'];
    const clientSecret = process.env['XERO_OAUTH_CLIENT_SECRET'];

    if (!clientId || !clientSecret) {
      this.logger.warn(`Xero token refresh skipped for ConnectorInstance ${connectorInstanceId}: XERO_OAUTH_CLIENT_ID/XERO_OAUTH_CLIENT_SECRET not configured — serving stored token (may be stale)`);
      return { tenantId: merged.tenantId, accessToken: merged.accessToken, refreshToken: merged.refreshToken };
    }

    const refreshed = await this.xeroToken.refresh({ clientId, clientSecret, refreshToken: merged.refreshToken });
    const accessTokenExpiresAt = Date.now() + refreshed.expiresInSec * 1000;

    const updatedSecret: Record<string, unknown> = {
      ...parsed,
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken,
      accessTokenExpiresAt,
    };
    try {
      // Phase-aware write-back (W0.12).
      await this.secretRefService.update(instance.organizationId, secretRef.secretRefId, { value: JSON.stringify(updatedSecret) }, 'system-oauth-refresh');
    } catch (err) {
      this.logger.warn(`Xero token refresh persisted-write failed for ConnectorInstance ${connectorInstanceId} (continuing with in-memory token): ${(err as Error).message}`);
    }

    return { tenantId: merged.tenantId, accessToken: refreshed.accessToken, refreshToken: refreshed.refreshToken };
  }

  /**
   * QuickBooks Online OAuth2 (QUICKBOOKS_OAUTH2) materialiser.
   *
   * Refreshes the access token svc-side using the deployment-wide QuickBooks
   * OAuth client credentials (env: QUICKBOOKS_OAUTH_CLIENT_ID /
   * QUICKBOOKS_OAUTH_CLIENT_SECRET). Intuit rotates the refresh token on each
   * refresh (~100-day rolling, single-use) — the new refreshToken is written
   * back to Vault. Same best-effort write + concurrency semantics as
   * materialiseMicrosoftOAuth2.
   */
  private async materialiseQuickbooksOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, secretRef: SecretRef): Promise<ResolvedQuickbooksOAuth2Credentials> {
    // realmId is non-secret → lives on instance.metadata (written by the OAuth callback
    // from the Intuit query param). accessToken and refreshToken (type=password) live
    // in Vault. Merge defensively; Vault wins on any collision so a regression that
    // double-stores a token can never leak the metadata copy.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
    if (typeof merged.realmId !== 'string' || !merged.realmId) {
      throw new BadRequestException(`QuickBooks Online OAuth2 ConnectorInstance ${connectorInstanceId} is missing realmId on metadata`);
    }
    if (typeof merged.accessToken !== 'string' || !merged.accessToken) {
      throw new BadRequestException(`QuickBooks Online OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
    }
    if (typeof merged.refreshToken !== 'string' || !merged.refreshToken) {
      throw new BadRequestException(`QuickBooks Online OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing refreshToken`);
    }

    const clientId = process.env['QUICKBOOKS_OAUTH_CLIENT_ID'];
    const clientSecret = process.env['QUICKBOOKS_OAUTH_CLIENT_SECRET'];

    if (!clientId || !clientSecret) {
      this.logger.warn(`QuickBooks token refresh skipped for ConnectorInstance ${connectorInstanceId}: QUICKBOOKS_OAUTH_CLIENT_ID/QUICKBOOKS_OAUTH_CLIENT_SECRET not configured — serving stored token (may be stale)`);
      return { realmId: merged.realmId, accessToken: merged.accessToken, refreshToken: merged.refreshToken };
    }

    const refreshed = await this.quickbooksToken.refresh({ clientId, clientSecret, refreshToken: merged.refreshToken });
    const accessTokenExpiresAt = Date.now() + refreshed.expiresInSec * 1000;

    const updatedSecret: Record<string, unknown> = {
      ...parsed,
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken,
      accessTokenExpiresAt,
    };
    try {
      // Phase-aware write-back (W0.12).
      await this.secretRefService.update(instance.organizationId, secretRef.secretRefId, { value: JSON.stringify(updatedSecret) }, 'system-oauth-refresh');
    } catch (err) {
      this.logger.warn(`QuickBooks token refresh persisted-write failed for ConnectorInstance ${connectorInstanceId} (continuing with in-memory token): ${(err as Error).message}`);
    }

    return { realmId: merged.realmId, accessToken: refreshed.accessToken, refreshToken: refreshed.refreshToken };
  }

  private materialiseLinkedinOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedLinkedinOAuth2Credentials {
    // personId is non-secret → lives on instance.metadata (written by the OAuth callback
    // from the /v2/userinfo endpoint, urn:li:person: prefix stripped).
    // accessToken (and optional refreshToken for MDP partners) live in Vault.
    // Merge defensively; Vault wins on any collision so a regression that
    // double-stores a token can never leak the metadata copy.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
    if (typeof merged.personId !== 'string' || !merged.personId) {
      throw new BadRequestException(`LinkedIn OAuth2 ConnectorInstance ${connectorInstanceId} is missing personId on metadata`);
    }
    if (typeof merged.accessToken !== 'string' || !merged.accessToken) {
      throw new BadRequestException(`LinkedIn OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
    }
    // refreshToken is optional — standard sign-in OAuth2 does not issue refresh tokens.
    // MDP partners may receive one; include it when present.
    const result: ResolvedLinkedinOAuth2Credentials = {
      personId: merged.personId,
      accessToken: merged.accessToken,
    };
    if (typeof merged.refreshToken === 'string' && merged.refreshToken) {
      return { ...result, refreshToken: merged.refreshToken };
    }
    return result;
  }

  /**
   * Zoom OAuth2 (ZOOM_OAUTH2) materialiser.
   *
   * Refreshes the access token svc-side using the deployment-wide Zoom OAuth
   * client credentials (env: ZOOM_OAUTH_CLIENT_ID / ZOOM_OAUTH_CLIENT_SECRET).
   * Zoom rotates the refresh token on each refresh (90-day rolling, single-use)
   * — the new refreshToken is written back to Vault. Same best-effort write +
   * concurrency semantics as materialiseMicrosoftOAuth2.
   */
  private async materialiseZoomOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, secretRef: SecretRef): Promise<ResolvedZoomOAuth2Credentials> {
    // userId and accountId are non-secret → live on instance.metadata (written by the OAuth
    // callback after calling GET /v2/users/me). accessToken and refreshToken (type=password)
    // live in Vault. Merge defensively; Vault wins on any collision so a regression that
    // double-stores a token can never leak the metadata copy.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
    if (typeof merged.userId !== 'string' || !merged.userId) {
      throw new BadRequestException(`Zoom OAuth2 ConnectorInstance ${connectorInstanceId} is missing userId on metadata`);
    }
    if (typeof merged.accountId !== 'string' || !merged.accountId) {
      throw new BadRequestException(`Zoom OAuth2 ConnectorInstance ${connectorInstanceId} is missing accountId on metadata`);
    }
    if (typeof merged.accessToken !== 'string' || !merged.accessToken) {
      throw new BadRequestException(`Zoom OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
    }
    if (typeof merged.refreshToken !== 'string' || !merged.refreshToken) {
      throw new BadRequestException(`Zoom OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing refreshToken`);
    }

    const clientId = process.env['ZOOM_OAUTH_CLIENT_ID'];
    const clientSecret = process.env['ZOOM_OAUTH_CLIENT_SECRET'];

    if (!clientId || !clientSecret) {
      this.logger.warn(`Zoom token refresh skipped for ConnectorInstance ${connectorInstanceId}: ZOOM_OAUTH_CLIENT_ID/ZOOM_OAUTH_CLIENT_SECRET not configured — serving stored token (may be stale)`);
      return {
        userId: merged.userId,
        accountId: merged.accountId,
        accessToken: merged.accessToken,
        refreshToken: merged.refreshToken,
      };
    }

    const refreshed = await this.zoomToken.refresh({ clientId, clientSecret, refreshToken: merged.refreshToken });
    const accessTokenExpiresAt = Date.now() + refreshed.expiresInSec * 1000;

    const updatedSecret: Record<string, unknown> = {
      ...parsed,
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken,
      accessTokenExpiresAt,
    };
    try {
      // Phase-aware write-back (W0.12).
      await this.secretRefService.update(instance.organizationId, secretRef.secretRefId, { value: JSON.stringify(updatedSecret) }, 'system-oauth-refresh');
    } catch (err) {
      this.logger.warn(`Zoom token refresh persisted-write failed for ConnectorInstance ${connectorInstanceId} (continuing with in-memory token): ${(err as Error).message}`);
    }

    return {
      userId: merged.userId,
      accountId: merged.accountId,
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken,
    };
  }

  private materialiseLinearApiKey(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedLinearApiKeyCredentials {
    // The apiKey (lin_api_*) is type=password → lives entirely in Vault payload (parsed).
    // Single-field pure-Vault envelope — no metadata split needed.
    if (typeof parsed.apiKey !== 'string' || !parsed.apiKey) {
      throw new BadRequestException(`Linear API key vault secret for ConnectorInstance ${connectorInstanceId} is missing apiKey`);
    }
    return { apiKey: parsed.apiKey };
  }

  private materialiseLinearOAuth2(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedLinearOAuth2Credentials {
    // Both accessToken and refreshToken are type=password → Vault payload (parsed).
    // Linear OAuth2 handshake stores both tokens in the SecretRef Vault payload.
    // Access tokens expire (~10 min); refresh tokens are long-lived.
    if (typeof parsed.accessToken !== 'string' || !parsed.accessToken) {
      throw new BadRequestException(`Linear OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
    }
    if (typeof parsed.refreshToken !== 'string' || !parsed.refreshToken) {
      throw new BadRequestException(`Linear OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing refreshToken`);
    }
    return { accessToken: parsed.accessToken, refreshToken: parsed.refreshToken };
  }

  private materialiseApiKey(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedApiKeyCredentials {
    const apiKey = parsed.apiKey;
    if (typeof apiKey !== 'string' || !apiKey) {
      throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing apiKey`);
    }
    return { apiKey };
  }

  private materialiseJobvite(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedJobviteCredentials {
    const apiKey = parsed.apiKey;
    const apiSecret = parsed.apiSecret;
    if (typeof apiKey !== 'string' || !apiKey) {
      throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing apiKey`);
    }
    if (typeof apiSecret !== 'string' || !apiSecret) {
      throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing apiSecret`);
    }
    return { apiKey, apiSecret };
  }

  private materialiseTrello(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedTrelloCredentials {
    // Both apiKey and token are password-typed (Vault). Generic arm drops token.
    const apiKey = parsed.apiKey;
    const token = parsed.token;
    if (typeof apiKey !== 'string' || !apiKey) {
      throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing apiKey`);
    }
    if (typeof token !== 'string' || !token) {
      throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing token`);
    }
    return { apiKey, token };
  }

  private materialiseCopper(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedCopperCredentials {
    // apiKey is password-typed (Vault); email is text-typed (non-secret, metadata).
    // Merge defensively; Vault wins on any collision.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
    const apiKey = merged.apiKey;
    const email = merged.email;
    if (typeof apiKey !== 'string' || !apiKey) {
      throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing apiKey`);
    }
    if (typeof email !== 'string' || !email) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.email is missing or not a string`);
    }
    return { apiKey, email };
  }

  private materialiseConnectwise(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedConnectwiseCredentials {
    // clientId, publicKey, privateKey are password-typed (Vault).
    // companyId and siteUrl are text-typed (non-secret, metadata).
    // Merge defensively; Vault wins on any collision.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
    const clientId = merged.clientId;
    const companyId = merged.companyId;
    const publicKey = merged.publicKey;
    const privateKey = merged.privateKey;
    const siteUrl = merged.siteUrl;
    if (typeof clientId !== 'string' || !clientId) {
      throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing clientId`);
    }
    if (typeof companyId !== 'string' || !companyId) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.companyId is missing or not a string`);
    }
    if (typeof publicKey !== 'string' || !publicKey) {
      throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing publicKey`);
    }
    if (typeof privateKey !== 'string' || !privateKey) {
      throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing privateKey`);
    }
    if (typeof siteUrl !== 'string' || !siteUrl) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.siteUrl is missing or not a string`);
    }
    return { clientId, companyId, publicKey, privateKey, siteUrl };
  }

  private materialiseContentful(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedContentfulCredentials {
    // accessToken is password-typed (Vault); spaceId is text-typed (non-secret, metadata).
    // Merge defensively; Vault wins on any collision.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
    const accessToken = merged.accessToken;
    const spaceId = merged.spaceId;
    if (typeof accessToken !== 'string' || !accessToken) {
      throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
    }
    if (typeof spaceId !== 'string' || !spaceId) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.spaceId is missing or not a string`);
    }
    return { accessToken, spaceId };
  }

  private materialiseSentry(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedSentryCredentials {
    // authToken is password-typed (Vault); organization is text-typed (non-secret, metadata).
    // Merge defensively; Vault wins on any collision.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
    const authToken = merged.authToken;
    const organization = merged.organization;
    if (typeof authToken !== 'string' || !authToken) {
      throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing authToken`);
    }
    if (typeof organization !== 'string' || !organization) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.organization is missing or not a string`);
    }
    return { authToken, organization };
  }

  private materialiseSplunk(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedSplunkCredentials {
    // token is password-typed (Vault); baseUrl is text-typed (non-secret, metadata).
    // baseUrl SSRF is validated at svc validate time (enforceSchemaRegisteredUrlSsrfGuard).
    // Merge defensively; Vault wins on any collision.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
    const token = merged.token;
    const baseUrl = merged.baseUrl;
    if (typeof token !== 'string' || !token) {
      throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing token`);
    }
    if (typeof baseUrl !== 'string' || !baseUrl) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.baseUrl is missing or not a string`);
    }
    return { token, baseUrl };
  }

  /**
   * Materialise Zoho CRM / Books / Desk credentials (authType=API_KEY).
   *
   * Schema split:
   *   Vault (password-typed): refreshToken, clientSecret
   *   Metadata (text-typed):  clientId, dataCenter, organizationId (Books),
   *                            orgId (Desk)
   *
   * svc mints (or returns a cached) short-lived accessToken via the Self-Client
   * refresh-token grant. The accessToken + optional apiDomain are returned to
   * the runner; refreshToken and clientSecret stay in Vault forever.
   *
   * For zoho-desk: `baseUrl` is derived from the closed dataCenter enum
   * (desk.zoho.{dc}/api/v1) so the runner never needs to know the DC — it just
   * uses the pre-computed URL.
   */
  private async materialiseZoho(
    vendor: 'zoho-crm' | 'zoho-books' | 'zoho-desk',
    connectorInstanceId: string,
    instance: ConnectorInstance,
    parsed: Record<string, unknown>,
  ): Promise<ResolvedZohoCredentials> {
    const schema = this.connectorRegistry.tryGetSchema(vendor);
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

    const clientId = requireFieldFromMerged(connectorInstanceId, schema ?? { vendor, testable: false, fields: [] }, merged, 'clientId');
    const clientSecret = requireFieldFromMerged(connectorInstanceId, schema ?? { vendor, testable: false, fields: [] }, merged, 'clientSecret');
    const refreshToken = requireFieldFromMerged(connectorInstanceId, schema ?? { vendor, testable: false, fields: [] }, merged, 'refreshToken');
    const dataCenter = requireFieldFromMerged(connectorInstanceId, schema ?? { vendor, testable: false, fields: [] }, merged, 'dataCenter');

    // Mint (or retrieve cached) short-lived Zoho access token.
    let accessToken: string;
    let apiDomain: string | undefined;
    try {
      ({ accessToken, apiDomain } = await this.zohoToken.mintAndCache(
        connectorInstanceId,
        clientId,
        clientSecret,
        refreshToken,
        dataCenter,
      ));
    } catch (err) {
      this.throwClassifiedMintError('Zoho', connectorInstanceId, err);
    }

    // Closed dataCenter→TLD map — the same set used by ZohoTokenService.
    // Keys are the valid `dataCenter` credential field values.
    const DC_HOSTS: Readonly<Record<string, string>> = ZohoTokenService.DATA_CENTER_HOSTS;

    // Vendor-specific non-secret context fields (from metadata).
    if (vendor === 'zoho-books') {
      const organizationId = readMetadataString(instance.metadata, 'organizationId');
      if (!organizationId) {
        throw new BadRequestException(`Zoho Books ConnectorInstance ${connectorInstanceId} is missing organizationId on metadata`);
      }
      // Derive baseUrl from the closed dataCenter enum — NOT from user-supplied text.
      // Runner uses baseUrl directly; apiDomain (if present) overrides it client-side.
      const booksDcHost = DC_HOSTS[dataCenter];
      if (!booksDcHost) {
        throw new BadRequestException(`Zoho Books ConnectorInstance ${connectorInstanceId}: unknown dataCenter "${dataCenter}"`);
      }
      const baseUrl = `https://www.zohoapis.${dataCenter}/books/v3`;
      return { accessToken, ...(apiDomain !== undefined ? { apiDomain } : {}), organizationId, baseUrl };
    }

    if (vendor === 'zoho-desk') {
      const orgId = readMetadataString(instance.metadata, 'orgId');
      if (!orgId) {
        throw new BadRequestException(`Zoho Desk ConnectorInstance ${connectorInstanceId} is missing orgId on metadata`);
      }
      // Derive baseUrl from the closed dataCenter enum — NOT from user-supplied text.
      const deskDcHost = DC_HOSTS[dataCenter];
      if (!deskDcHost) {
        throw new BadRequestException(`Zoho Desk ConnectorInstance ${connectorInstanceId}: unknown dataCenter "${dataCenter}"`);
      }
      const baseUrl = `https://desk.zoho.${dataCenter}/api/v1`;
      return { accessToken, ...(apiDomain !== undefined ? { apiDomain } : {}), orgId, baseUrl };
    }

    // zoho-crm: no additional context fields.
    return { accessToken, ...(apiDomain !== undefined ? { apiDomain } : {}) };
  }

  /**
   * Resolve MongoDB credentials (authType=MONGODB_CONNECTION_STRING).
   *
   * The credential schema stores `connectionString` as a password-typed field
   * (→ Vault JSON `{ connectionString: "..." }`). The optional `database`
   * override is text-typed (→ instance.metadata).
   *
   * Audit ref: 2026-05-29-runner-connectors-security.md [CRITICAL]
   */
  private materialiseMongoDb(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedMongoDbCredentials {
    const connectionString = parsed.connectionString;
    if (typeof connectionString !== 'string' || !connectionString) {
      throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing connectionString`);
    }
    const metadata = instance.metadata ?? {};
    const database = typeof metadata.database === 'string' && metadata.database ? metadata.database : undefined;
    return { connectionString, ...(database !== undefined ? { database } : {}) };
  }

  /**
   * Resolve WooCommerce credentials (authType=WOOCOMMERCE_API_KEY).
   *
   * The credential schema stores `consumerKey` and `consumerSecret` as
   * password-typed fields (→ Vault JSON `{ consumerKey, consumerSecret }`),
   * and `storeUrl` as a text-typed field (→ instance.metadata).
   *
   * storeUrl SSRF is enforced at svc validate time
   * (enforceSchemaRegisteredUrlSsrfGuard, case 'woocommerce', every env). (S7 resolved.)
   *
   * Audit ref: 2026-05-29-runner-connectors-security.md [CRITICAL]
   */
  private materialiseWoocommerce(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedWoocommerceCredentials {
    const consumerKey = parsed.consumerKey;
    const consumerSecret = parsed.consumerSecret;
    if (typeof consumerKey !== 'string' || !consumerKey) {
      throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing consumerKey`);
    }
    if (typeof consumerSecret !== 'string' || !consumerSecret) {
      throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing consumerSecret`);
    }
    const metadata = instance.metadata ?? {};
    const storeUrl = metadata.storeUrl;
    if (typeof storeUrl !== 'string' || !storeUrl) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.storeUrl is missing or not a string`);
    }
    return { storeUrl, consumerKey, consumerSecret };
  }

  private materialiseTwilio(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedTwilioCredentials {
    // accountSid (text) lands in metadata; authToken (password) in Vault.
    // Merge defensively; Vault wins on any collision so a regression that
    // double-stores the token can't leak the metadata copy.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
    if (typeof merged.accountSid !== 'string' || !merged.accountSid) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.accountSid is missing or not a string`);
    }
    if (typeof merged.authToken !== 'string' || !merged.authToken) {
      throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing authToken`);
    }
    return { accountSid: merged.accountSid, authToken: merged.authToken };
  }

  private materialiseAwsSns(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedAwsSnsCredentials {
    // accessKeyId + region live on metadata; secretAccessKey in Vault.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
    if (typeof merged.accessKeyId !== 'string' || !merged.accessKeyId) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.accessKeyId is missing or not a string`);
    }
    if (typeof merged.secretAccessKey !== 'string' || !merged.secretAccessKey) {
      throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing secretAccessKey`);
    }
    if (typeof merged.region !== 'string' || !merged.region) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.region is missing or not a string`);
    }
    return { accessKeyId: merged.accessKeyId, secretAccessKey: merged.secretAccessKey, region: merged.region };
  }

  private materialiseAwsAccessKey(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, vendor: string | undefined): ResolvedAwsAccessKeyCredentials {
    // accessKeyId + region are type=text (instance.metadata);
    // secretAccessKey is type=password (Vault). Merge defensively; Vault wins
    // on any collision so a regression that double-stores the secret can't leak
    // the metadata copy.
    //
    // queueUrl is ONLY meaningful for the SQS vendor (vendor === 'sqs'): it is
    // required and returned for SQS, and absent for all other AWS vendors that
    // share this authType (aws-dynamodb, aws-kinesis, aws-lambda, aws-comprehend,
    // aws-redshift, aws-bedrock). Using the vendor discriminator here mirrors the
    // existing generic_http / mcp / jobvite pattern in this method and is
    // future-proof for any new AWS vendor added with a 3-field schema.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
    if (typeof merged.accessKeyId !== 'string' || !merged.accessKeyId) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.accessKeyId is missing or not a string`);
    }
    if (typeof merged.secretAccessKey !== 'string' || !merged.secretAccessKey) {
      throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing secretAccessKey`);
    }
    if (typeof merged.region !== 'string' || !merged.region) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.region is missing or not a string`);
    }
    if (vendor === 'sqs') {
      // SQS is queue-scoped: queueUrl is a required part of the credential envelope.
      if (typeof merged.queueUrl !== 'string' || !merged.queueUrl) {
        throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.queueUrl is missing or not a string`);
      }
      return { accessKeyId: merged.accessKeyId, secretAccessKey: merged.secretAccessKey, region: merged.region, queueUrl: merged.queueUrl };
    }
    // All other AWS vendors (dynamodb, kinesis, lambda, comprehend, redshift, bedrock, etc.)
    // use a 3-field envelope — they are not queue-scoped and have no queueUrl in their schema.
    return { accessKeyId: merged.accessKeyId, secretAccessKey: merged.secretAccessKey, region: merged.region };
  }

  private materialiseKafkaSasl(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedKafkaSaslCredentials {
    // brokers, saslMechanism, username, ssl are type=text/select (instance.metadata);
    // password is type=password (Vault); caCert is type=pem (Vault, optional).
    // Merge defensively; Vault wins on any collision so a regression that
    // double-stores a secret can't leak the metadata copy.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

    const schema = this.connectorRegistry.tryGetSchema('kafka');
    if (!schema) {
      throw new BadRequestException('No credential schema registered for vendor "kafka"');
    }

    const brokers = requireFieldFromMerged(connectorInstanceId, schema, merged, 'brokers');
    const saslMechanism = requireFieldFromMerged(connectorInstanceId, schema, merged, 'saslMechanism');
    const username = requireFieldFromMerged(connectorInstanceId, schema, merged, 'username');
    const password = requireFieldFromMerged(connectorInstanceId, schema, merged, 'password');

    if (!['PLAIN', 'SCRAM-SHA-256', 'SCRAM-SHA-512'].includes(saslMechanism)) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId}: saslMechanism '${saslMechanism}' is not a valid value`);
    }

    // ssl is stored as a string 'true'/'false' from the select field; coerce to boolean.
    const sslRaw = merged.ssl;
    const ssl = sslRaw === 'true' || sslRaw === true;

    // caCert is optional — only present for self-signed / private CA clusters.
    const caCertRaw = merged.caCert;
    const caCert = typeof caCertRaw === 'string' && caCertRaw.trim() ? caCertRaw : undefined;

    return {
      brokers,
      saslMechanism: saslMechanism as 'PLAIN' | 'SCRAM-SHA-256' | 'SCRAM-SHA-512',
      username,
      password,
      ssl,
      ...(caCert !== undefined ? { caCert } : {}),
    };
  }

  private materialiseDiscordWebhook(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedDiscordWebhookCredentials {
    // webhookUrl is type='password' — the URL contains the channel token, so
    // the whole URL lands in Vault rather than being split across surfaces.
    const webhookUrl = parsed.webhookUrl;
    if (typeof webhookUrl !== 'string' || !webhookUrl) {
      throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing webhookUrl`);
    }
    return { webhookUrl };
  }

  private materialiseAzureBlob(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedAzureBlobCredentials {
    const accountKey = parsed.accountKey;
    if (typeof accountKey !== 'string' || !accountKey) {
      throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing accountKey`);
    }
    const meta = (instance.metadata ?? {}) as { accountName?: unknown };
    if (typeof meta.accountName !== 'string' || !meta.accountName) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.accountName is missing or not a string`);
    }
    return { accountName: meta.accountName, accountKey };
  }

  private materialiseSalesforce(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedSalesforceCredentials {
    const requireString = (field: 'username' | 'password' | 'securityToken'): string => {
      const v = parsed[field];
      if (typeof v !== 'string' || !v) {
        throw new BadRequestException(`Salesforce vault secret for ConnectorInstance ${connectorInstanceId} is missing or invalid ${field}`);
      }
      return v;
    };
    const meta = (instance.metadata ?? {}) as { loginUrl?: unknown };
    if (typeof meta.loginUrl !== 'string' || !meta.loginUrl) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.loginUrl is missing or not a string`);
    }
    return {
      loginUrl: meta.loginUrl,
      username: requireString('username'),
      password: requireString('password'),
      securityToken: requireString('securityToken'),
    };
  }

  // materialiseAdp removed (SEC-ADP, 2026-06-05). ADP cert/key/clientSecret must
  // never leave svc, so there is no resolved-credentials path for ADP. ADP API
  // calls are performed by AdpProxyService over mTLS; the runner only sends a
  // request spec. The credential CREATE/validate path (AdpMTLSOAuth2CredentialsDTO
  // in connectorInstance.service.ts) and Vault storage are unchanged.

  private async materialiseGoogleOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, secretRef: SecretRef): Promise<ResolvedGoogleOAuth2Credentials> {
    // Schema-driven `splitCredsByClassification` places `refreshToken` and
    // (BYO) `clientSecret` in vault and routes `clientId` (type='text') to
    // metadata. `grantedScopes` + `googleAccountEmail` aren't declared in
    // the runner schema — splitViaSchema funnels those non-schema extras to
    // metadata too. Merge so every field is read from a single view; vault
    // wins on overlap as a defensive measure against any future regression
    // that double-stores a secret in metadata. Mirrors `materialiseSftp`.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

    const refreshToken = merged.refreshToken;
    if (typeof refreshToken !== 'string' || !refreshToken) {
      throw new BadRequestException(`Google vault secret for ConnectorInstance ${connectorInstanceId} is missing refreshToken`);
    }
    const rawScopes = merged.grantedScopes;
    if (!Array.isArray(rawScopes)) {
      throw new BadRequestException(`Google ConnectorInstance ${connectorInstanceId} metadata is missing or invalid grantedScopes (expected array)`);
    }
    const grantedScopes: string[] = [];
    for (const s of rawScopes) {
      if (typeof s !== 'string' || !s) {
        throw new BadRequestException(`Google ConnectorInstance ${connectorInstanceId} has a non-string entry in metadata.grantedScopes`);
      }
      grantedScopes.push(s);
    }

    const clientId = typeof merged.clientId === 'string' && merged.clientId ? merged.clientId : undefined;
    const clientSecret = typeof merged.clientSecret === 'string' && merged.clientSecret ? merged.clientSecret : undefined;

    // Platform-OAuth instance: no per-instance clientSecret is stored (Vault
    // holds only the refreshToken). The runner refreshes with the deployment-
    // wide GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET env vars — a platform-wide
    // secret, never per-tenant — so we forward the refreshToken unchanged.
    // Behaviour is identical to before this fix.
    if (!clientSecret) {
      return { refreshToken, grantedScopes };
    }

    // BYO instance: refresh server-side so the user's clientSecret never leaves
    // svc, and forward only the short-lived accessToken (+ non-secret clientId).
    // The runner previously refreshed BYO tokens itself with the forwarded
    // secret; that secret no longer crosses the boundary. (4th auth-code/BYO
    // secret-to-runner leak — fixed 2026-06-02.)

    // clientId is required to refresh — Google binds the refresh token to the
    // issuing client_id and rejects a refresh whose client_id doesn't match.
    // The normal create path always stores it; a missing one means corrupt
    // state, so fail fast with a clear message rather than sending an empty
    // client_id to Google (opaque invalid_client).
    if (!clientId) {
      throw new BadRequestException(`BYO Google ConnectorInstance ${connectorInstanceId} is missing clientId (required to refresh the user's token)`);
    }

    // Expiry-aware: reuse a previously-minted accessToken while it is still
    // comfortably valid — no token round-trip, no Vault write. A freshly-
    // connected instance has none, so its first resolve always refreshes.
    const storedAccessToken = typeof merged.accessToken === 'string' && merged.accessToken ? merged.accessToken : undefined;
    const storedExpiresAt = this.parseEpochMs(merged.accessTokenExpiresAt);
    const now = Date.now();
    if (storedAccessToken && storedExpiresAt !== undefined && now < storedExpiresAt - GOOGLE_TOKEN_EXPIRY_SAFETY_MS) {
      return { clientId, accessToken: storedAccessToken, grantedScopes };
    }

    const refreshed = await this.googleToken.refresh({ clientId, clientSecret, refreshToken });
    const accessTokenExpiresAt = now + refreshed.expiresInSec * 1000;

    // Persist the minted accessToken + expiry back to Vault so subsequent
    // resolves reuse it (Google does NOT rotate the refresh token on refresh,
    // so refreshToken/clientSecret are preserved untouched via `...parsed`).
    // Best-effort: a write failure must NOT fail the run — the in-memory token
    // is valid and the next resolve simply refreshes again. Concurrent runs may
    // both refresh + write (last-write-wins); Google refresh tokens are stable
    // so a race can't strand the instance.
    const updatedSecret: Record<string, unknown> = {
      ...parsed,
      accessToken: refreshed.accessToken,
      accessTokenExpiresAt,
    };
    try {
      // Phase-aware write-back (W0.12).
      await this.secretRefService.update(instance.organizationId, secretRef.secretRefId, { value: JSON.stringify(updatedSecret) }, 'system-oauth-refresh');
    } catch (err) {
      this.logger.warn(`Google BYO token refresh persisted-write failed for ConnectorInstance ${connectorInstanceId} (continuing with in-memory token): ${(err as Error).message}`);
    }

    return { clientId, accessToken: refreshed.accessToken, grantedScopes };
  }

  private materialiseSftp(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedSftpCredentials {
    // Post-Task-3: schema-driven `splitCredsByClassification` places non-secret
    // fields (host/port/username/authMode/hostKeyFingerprint) in metadata and
    // secret-typed fields (password/privateKey/passphrase) in vault. Merge to
    // read every field from a single view; vault wins on overlap as a
    // defensive measure against any future regression that double-stores a
    // secret in metadata.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

    // Location ('metadata' vs 'vault secret') is derived from the schema's
    // field `type` inside `requireFieldFromMerged` — no per-vendor location
    // map is required, the schema is the single source of truth. `port` is
    // numeric (type='number') and `authMode` is a select with discrete enum
    // values, so both keep their bespoke checks below — the helper only
    // handles required non-empty strings.
    const schema = this.connectorRegistry.getSchema('sftp');
    const require = (key: string) => requireFieldFromMerged(connectorInstanceId, schema, merged, key);

    const host = require('host');
    const username = require('username');
    const authMode = merged.authMode;
    if (authMode !== 'password' && authMode !== 'ssh_key' && authMode !== 'ssh_key_with_passphrase') {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId}: invalid \`authMode\`='${String(authMode)}' on metadata`);
    }

    const result: Mutable<ResolvedSftpCredentials> = {
      host,
      username,
      authMode,
      hostKeyFingerprint: typeof merged.hostKeyFingerprint === 'string' ? merged.hostKeyFingerprint : null,
    };

    if (typeof merged.port === 'number' && Number.isInteger(merged.port)) {
      result.port = merged.port;
    }
    if (authMode === 'password') {
      result.password = require('password');
    }
    if (authMode === 'ssh_key' || authMode === 'ssh_key_with_passphrase') {
      result.privateKey = require('privateKey');
    }
    if (authMode === 'ssh_key_with_passphrase') {
      result.passphrase = require('passphrase');
    }

    return result;
  }

  // ─── Phase 4: email-class materialisers ──────────────────────────────────

  private materialiseSendgrid(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedSendgridCredentials {
    // apiKey is type='password' — the entire secret lives in Vault. No metadata
    // split needed; mirrors materialiseDiscordWebhook's pure-Vault pattern.
    const apiKey = parsed.apiKey;
    if (typeof apiKey !== 'string' || !apiKey) {
      throw new BadRequestException(`SendGrid vault secret for ConnectorInstance ${connectorInstanceId} is missing apiKey`);
    }
    return { apiKey };
  }

  private materialiseSmtp(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedSmtpCredentials {
    // host/port/secure/username are non-sensitive — live on instance.metadata.
    // password is type='password' — lives in Vault. Merge defensively; Vault
    // wins on any (defensive) overlap. Mirrors materialiseTwilio's pattern.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

    if (typeof merged.host !== 'string' || !merged.host) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.host is missing or not a string`);
    }
    // port arrives as a string from the form ("465", "587") — coerce to Number.
    const rawPort = merged.port;
    const port = typeof rawPort === 'number' ? rawPort : Number(rawPort);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.port is missing or not a valid port number`);
    }
    // secure arrives as a string "true"/"false" from the form — coerce to Boolean.
    const rawSecure = merged.secure;
    let secure: boolean;
    if (typeof rawSecure === 'boolean') {
      secure = rawSecure;
    } else if (rawSecure === 'true') {
      secure = true;
    } else if (rawSecure === 'false') {
      secure = false;
    } else {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.secure is missing or not a boolean`);
    }
    if (typeof merged.username !== 'string' || !merged.username) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId} metadata.username is missing or not a string`);
    }
    if (typeof merged.password !== 'string' || !merged.password) {
      throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing password`);
    }
    return { host: merged.host, port, secure, username: merged.username, password: merged.password };
  }

  // ─── Phase 5: database-class materialisers ───────────────────────────────

  private materialisePostgres(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedPostgresCredentials {
    // host/port/database/username/ssl are non-sensitive — live on
    // instance.metadata. password is type='password' — lives in Vault. Merge
    // defensively; Vault wins on any (defensive) overlap. Mirrors
    // materialiseSmtp's pattern.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
    return this.materialisePostgresLikeUserpass(connectorInstanceId, merged, 'Postgres');
  }

  private materialiseMysql(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedMysqlCredentials {
    // Identical field shape to materialisePostgres — single helper enforces
    // the host/port/database/username/password/ssl contract. The envelope arm
    // differs so the runner dispatcher picks mysql2 instead of pg.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };
    return this.materialisePostgresLikeUserpass(connectorInstanceId, merged, 'MySQL');
  }

  /**
   * Shared materialiser for postgres + mysql which share the six-field
   * host/port/database/username/password/ssl shape byte-for-byte. The vendor
   * argument only flavours error messages; the return type is satisfied by
   * both `ResolvedPostgresCredentials` and `ResolvedMysqlCredentials`.
   */
  private materialisePostgresLikeUserpass(connectorInstanceId: string, merged: Record<string, unknown>, vendorLabel: 'Postgres' | 'MySQL'): ResolvedPostgresCredentials {
    if (typeof merged.host !== 'string' || !merged.host) {
      throw new BadRequestException(`${vendorLabel} ConnectorInstance ${connectorInstanceId} metadata.host is missing or not a string`);
    }
    // port arrives as a string from the form ("5432", "3306") — coerce to Number.
    const rawPort = merged.port;
    const port = typeof rawPort === 'number' ? rawPort : Number(rawPort);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new BadRequestException(`${vendorLabel} ConnectorInstance ${connectorInstanceId} metadata.port is missing or not a valid port number`);
    }
    if (typeof merged.database !== 'string' || !merged.database) {
      throw new BadRequestException(`${vendorLabel} ConnectorInstance ${connectorInstanceId} metadata.database is missing or not a string`);
    }
    if (typeof merged.username !== 'string' || !merged.username) {
      throw new BadRequestException(`${vendorLabel} ConnectorInstance ${connectorInstanceId} metadata.username is missing or not a string`);
    }
    if (typeof merged.password !== 'string' || !merged.password) {
      throw new BadRequestException(`Vault secret for ${vendorLabel} ConnectorInstance ${connectorInstanceId} is missing password`);
    }
    if (merged.ssl !== 'require' && merged.ssl !== 'disable') {
      throw new BadRequestException(`${vendorLabel} ConnectorInstance ${connectorInstanceId} metadata.ssl must be 'require' or 'disable'`);
    }
    return {
      host: merged.host,
      port,
      database: merged.database,
      username: merged.username,
      password: merged.password,
      ssl: merged.ssl,
    };
  }

  private materialiseMssql(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedMssqlCredentials {
    // server/port/database/username/encrypt are non-sensitive — live on
    // instance.metadata. password is type='password' — lives in Vault. Merge
    // defensively; Vault wins on any (defensive) overlap. Distinct from
    // postgres/mysql because the field is `server` not `host` and `encrypt`
    // (boolean string) replaces `ssl` (select).
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

    if (typeof merged.server !== 'string' || !merged.server) {
      throw new BadRequestException(`SQL Server ConnectorInstance ${connectorInstanceId} metadata.server is missing or not a string`);
    }
    const rawPort = merged.port;
    const port = typeof rawPort === 'number' ? rawPort : Number(rawPort);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new BadRequestException(`SQL Server ConnectorInstance ${connectorInstanceId} metadata.port is missing or not a valid port number`);
    }
    if (typeof merged.database !== 'string' || !merged.database) {
      throw new BadRequestException(`SQL Server ConnectorInstance ${connectorInstanceId} metadata.database is missing or not a string`);
    }
    if (typeof merged.username !== 'string' || !merged.username) {
      throw new BadRequestException(`SQL Server ConnectorInstance ${connectorInstanceId} metadata.username is missing or not a string`);
    }
    if (typeof merged.password !== 'string' || !merged.password) {
      throw new BadRequestException(`Vault secret for SQL Server ConnectorInstance ${connectorInstanceId} is missing password`);
    }
    // encrypt arrives as the string "true"/"false" from the form — coerce to Boolean.
    const rawEncrypt = merged.encrypt;
    let encrypt: boolean;
    if (typeof rawEncrypt === 'boolean') {
      encrypt = rawEncrypt;
    } else if (rawEncrypt === 'true') {
      encrypt = true;
    } else if (rawEncrypt === 'false') {
      encrypt = false;
    } else {
      throw new BadRequestException(`SQL Server ConnectorInstance ${connectorInstanceId} metadata.encrypt must be 'true' or 'false'`);
    }
    return {
      server: merged.server,
      port,
      database: merged.database,
      username: merged.username,
      password: merged.password,
      encrypt,
    };
  }

  // ─── GitHub materialisers ────────────────────────────────────────────────

  private materialiseGitHubPat(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedGitHubPatCredentials {
    // token is type='password' — lives entirely in Vault.
    const token = parsed.token;
    if (typeof token !== 'string' || !token) {
      throw new BadRequestException(`GitHub PAT vault secret for ConnectorInstance ${connectorInstanceId} is missing token`);
    }
    return { token };
  }

  private materialiseGitHubApp(connectorInstanceId: string, parsed: Record<string, unknown>, instance?: { metadata?: Record<string, unknown> | null }): ResolvedGitHubAppCredentials {
    // privateKey is type='pem' → Vault payload (parsed).
    // appId and installationId are type='text' → instance.metadata (non-sensitive).
    // Merge defensively; Vault wins on any overlap so a regression that
    // double-stores text fields can't leak the metadata copy.
    const merged: Record<string, unknown> = { ...(instance?.metadata ?? {}), ...parsed };

    const appId = merged.appId;
    if (typeof appId !== 'string' || !appId) {
      throw new BadRequestException(`GitHub App vault secret for ConnectorInstance ${connectorInstanceId} is missing appId`);
    }
    const privateKey = merged.privateKey;
    if (typeof privateKey !== 'string' || !privateKey) {
      throw new BadRequestException(`GitHub App vault secret for ConnectorInstance ${connectorInstanceId} is missing privateKey`);
    }
    const installationId = merged.installationId;
    if (typeof installationId !== 'string' || !installationId) {
      throw new BadRequestException(`GitHub App vault secret for ConnectorInstance ${connectorInstanceId} is missing installationId`);
    }
    return { appId, privateKey, installationId };
  }

  // ─── M365 materialiser ───────────────────────────────────────────────────

  private async materialiseMicrosoftOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, secretRef: SecretRef, vendor: string | undefined): Promise<ResolvedMicrosoftOAuth2Credentials> {
    // tenantId and clientId are type='text' → instance.metadata.
    // clientSecret, accessToken, refreshToken are type='password' → Vault payload (parsed).
    // grantedScopes is optional type='text' → instance.metadata.
    // Merge defensively; Vault wins on any overlap so a regression that
    // double-stores a secret can't leak the metadata copy.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

    if (typeof merged.tenantId !== 'string' || !merged.tenantId) {
      throw new BadRequestException(`M365 ConnectorInstance ${connectorInstanceId} is missing tenantId on metadata`);
    }
    if (typeof merged.clientId !== 'string' || !merged.clientId) {
      throw new BadRequestException(`M365 ConnectorInstance ${connectorInstanceId} is missing clientId on metadata`);
    }
    if (typeof merged.clientSecret !== 'string' || !merged.clientSecret) {
      throw new BadRequestException(`M365 vault secret for ConnectorInstance ${connectorInstanceId} is missing clientSecret`);
    }
    if (typeof merged.refreshToken !== 'string' || !merged.refreshToken) {
      throw new BadRequestException(`M365 vault secret for ConnectorInstance ${connectorInstanceId} is missing refreshToken`);
    }

    const tenantId = merged.tenantId;
    const clientId = merged.clientId;
    const clientSecret = merged.clientSecret;
    const refreshToken = merged.refreshToken;
    const grantedScopes = typeof merged.grantedScopes === 'string' && merged.grantedScopes ? merged.grantedScopes : undefined;
    // dataverseUrl flows through for the dynamics365 vendor only (instance
    // metadata field). m365 and power-bi instances leave it unset.
    const dataverseUrl = typeof merged.dataverseUrl === 'string' && merged.dataverseUrl ? merged.dataverseUrl : undefined;

    // Vendor-aware refresh scope — matches the per-vendor runner scopes:
    //   m365 → Graph, dynamics365 → Dataverse, power-bi → Power BI.
    const scope = this.microsoftRefreshScope(connectorInstanceId, vendor, dataverseUrl);

    // Q1 (expiry-aware): if a previously-refreshed accessToken is stored AND is
    // still comfortably valid, hand it back unchanged — no token round-trip, no
    // Vault write. `accessTokenExpiresAt` is populated by this method's own
    // persistence path below; a freshly-connected instance has none, so the
    // first resolve always refreshes (the original OAuth-callback accessToken
    // is short-lived and usually already expired).
    const storedAccessToken = typeof merged.accessToken === 'string' && merged.accessToken ? merged.accessToken : undefined;
    const storedExpiresAt = this.parseEpochMs(merged.accessTokenExpiresAt);
    const now = Date.now();
    if (storedAccessToken && storedExpiresAt !== undefined && now < storedExpiresAt - MICROSOFT_TOKEN_EXPIRY_SAFETY_MS) {
      return this.buildMicrosoftEnvelope(tenantId, clientId, storedAccessToken, grantedScopes, dataverseUrl);
    }

    // Refresh in svc — clientSecret + refreshToken never leave svc. (The runner
    // previously refreshed on a 401 with the forwarded secret; that secret no
    // longer crosses the boundary.)
    const refreshed = await this.microsoftToken.refresh({ tenantId, clientId, clientSecret, refreshToken, scope });
    const accessTokenExpiresAt = now + refreshed.expiresInSec * 1000;

    // Q2 (persist rotated token): write the refreshed accessToken, the
    // (possibly Azure-rotated) refreshToken, and the computed expiry back to
    // Vault so subsequent resolves reuse the token instead of re-refreshing,
    // and so the rolling refresh-token chain is never broken. Best-effort: a
    // write failure must NOT fail the run — the in-memory token is valid and
    // the next resolve simply refreshes again.
    //
    // Concurrency: two simultaneous runs for one instance may both refresh and
    // write (last-write-wins). Azure AD's refresh-token reuse grace window
    // keeps the losing run's refresh token valid, so a race cannot strand the
    // instance; the expiry-aware gate above makes this rare in steady state.
    const updatedSecret: Record<string, unknown> = {
      ...parsed,
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken,
      accessTokenExpiresAt,
    };
    try {
      // Phase-aware write-back (W0.12).
      await this.secretRefService.update(instance.organizationId, secretRef.secretRefId, { value: JSON.stringify(updatedSecret) }, 'system-oauth-refresh');
    } catch (err) {
      this.logger.warn(`Microsoft token refresh persisted-write failed for ConnectorInstance ${connectorInstanceId} (continuing with in-memory token): ${(err as Error).message}`);
    }

    return this.buildMicrosoftEnvelope(tenantId, clientId, refreshed.accessToken, grantedScopes, dataverseUrl);
  }

  /** Vendor-specific Azure AD refresh scope. */
  private microsoftRefreshScope(connectorInstanceId: string, vendor: string | undefined, dataverseUrl: string | undefined): string {
    if (vendor === 'dynamics365') {
      if (!dataverseUrl) {
        throw new BadRequestException(`dynamics365 ConnectorInstance ${connectorInstanceId} is missing dataverseUrl metadata`);
      }
      // dataverseUrl is customer-supplied and forms the OAuth scope resource;
      // require a well-formed HTTPS URL so a malformed value can't produce a
      // garbage scope (secrev SEV-M). The runner separately SSRF-guards it as
      // the API base URL via assertPublicUrl.
      let parsedDataverse: URL;
      try {
        parsedDataverse = new URL(dataverseUrl);
      } catch {
        throw new BadRequestException(`dynamics365 ConnectorInstance ${connectorInstanceId} has a malformed dataverseUrl`);
      }
      if (parsedDataverse.protocol !== 'https:') {
        throw new BadRequestException(`dynamics365 ConnectorInstance ${connectorInstanceId} dataverseUrl must be an https URL`);
      }
      // Mirror the runner's normaliseDataverseUrl: strip trailing slash +
      // trailing /api/data/vX so we derive the resource scope from one input.
      const base = dataverseUrl
        .trim()
        .replace(/\/+$/, '')
        .replace(/\/api\/data\/v[0-9.]+$/, '');
      return `${base}/.default`;
    }
    if (vendor === 'power-bi') {
      return 'https://analysis.windows.net/powerbi/api/.default';
    }
    return 'https://graph.microsoft.com/.default';
  }

  /** Build the secret-free resolved envelope handed to the runner. */
  private buildMicrosoftEnvelope(tenantId: string, clientId: string, accessToken: string, grantedScopes: string | undefined, dataverseUrl: string | undefined): ResolvedMicrosoftOAuth2Credentials {
    let env: ResolvedMicrosoftOAuth2Credentials = { tenantId, clientId, accessToken };
    if (grantedScopes) env = { ...env, grantedScopes };
    if (dataverseUrl) env = { ...env, dataverseUrl };
    return env;
  }

  /** Coerce a stored `accessTokenExpiresAt` (epoch ms number, or ISO/number string) to epoch ms. */
  private parseEpochMs(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value) {
      const asNum = Number(value);
      if (Number.isFinite(asNum)) return asNum;
      const asDate = Date.parse(value);
      if (Number.isFinite(asDate)) return asDate;
    }
    return undefined;
  }

  // ─── Snowflake materialisers ─────────────────────────────────────────────

  private materialiseSnowflakeKeypair(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedSnowflakeKeypairCredentials {
    // account/username/database/warehouse/schema/role/authMode are type='text'|'select'
    // → instance.metadata. privateKey is type='pem' → Vault payload (parsed).
    // Merge defensively; Vault wins on any overlap.
    const schema = this.connectorRegistry.tryGetSchema('snowflake');
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

    const requireField = (key: string) => requireFieldFromMerged(connectorInstanceId, schema!, merged, key);

    const account = requireField('account');
    const username = requireField('username');
    const privateKey = requireField('privateKey');
    const database = requireField('database');
    const warehouse = requireField('warehouse');
    const schemaName = requireField('schema');

    const result: ResolvedSnowflakeKeypairCredentials = {
      account,
      username,
      privateKey,
      database,
      warehouse,
      schema: schemaName,
    };

    if (typeof merged.role === 'string' && merged.role) {
      return { ...result, role: merged.role };
    }

    return result;
  }

  private materialiseSnowflakePassword(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedSnowflakePasswordCredentials {
    // account/username/database/warehouse/schema/role/authMode are type='text'|'select'
    // → instance.metadata. password is type='password' → Vault payload (parsed).
    // Merge defensively; Vault wins on any overlap.
    const schema = this.connectorRegistry.tryGetSchema('snowflake');
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

    const requireField = (key: string) => requireFieldFromMerged(connectorInstanceId, schema!, merged, key);

    const account = requireField('account');
    const username = requireField('username');
    const password = requireField('password');
    const database = requireField('database');
    const warehouse = requireField('warehouse');
    const schemaName = requireField('schema');

    const result: ResolvedSnowflakePasswordCredentials = {
      account,
      username,
      password,
      database,
      warehouse,
      schema: schemaName,
    };

    if (typeof merged.role === 'string' && merged.role) {
      return { ...result, role: merged.role };
    }

    return result;
  }

  private materialiseDatabricks(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedDatabricksCredentials {
    // host and httpPath are type='text' → instance.metadata.
    // token is type='password' → Vault payload (parsed).
    // Merge defensively; Vault wins on any overlap.
    const schema = this.connectorRegistry.tryGetSchema('databricks');
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

    const requireField = (key: string) => requireFieldFromMerged(connectorInstanceId, schema!, merged, key);

    return {
      host: requireField('host'),
      token: requireField('token'),
      httpPath: requireField('httpPath'),
    };
  }

  // ─── Phase 4: generic_http materialisers ─────────────────────────────────

  private materialiseGenericHttpBearer(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedGenericHttpBearerCredentials {
    const token = parsed.token;
    if (typeof token !== 'string' || !token) {
      throw new BadRequestException(`generic_http BEARER vault secret for ConnectorInstance ${connectorInstanceId} is missing token`);
    }
    return { token };
  }

  private materialiseGenericHttpBasic(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedGenericHttpBasicCredentials {
    const username = parsed.username;
    const password = parsed.password;
    if (typeof username !== 'string' || !username) {
      throw new BadRequestException(`generic_http BASIC vault secret for ConnectorInstance ${connectorInstanceId} is missing username`);
    }
    if (typeof password !== 'string' || !password) {
      throw new BadRequestException(`generic_http BASIC vault secret for ConnectorInstance ${connectorInstanceId} is missing password`);
    }
    return { username, password };
  }

  private materialiseGenericHttpApiKey(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedGenericHttpApiKeyCredentials {
    const value = parsed.value;
    if (typeof value !== 'string' || !value) {
      throw new BadRequestException(`generic_http API_KEY vault secret for ConnectorInstance ${connectorInstanceId} is missing value`);
    }
    const meta = (instance.metadata ?? {}) as { headerName?: unknown };
    if (typeof meta.headerName !== 'string' || !meta.headerName) {
      throw new BadRequestException(`generic_http API_KEY ConnectorInstance ${connectorInstanceId} metadata.headerName is missing or not a string`);
    }
    return { headerName: meta.headerName, value };
  }

  private async materialiseGenericHttpOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): Promise<ResolvedGenericHttpOAuth2ClientCredentialsCredentials> {
    const clientId = parsed.clientId;
    const clientSecret = parsed.clientSecret;
    if (typeof clientId !== 'string' || !clientId) {
      throw new BadRequestException(`generic_http OAUTH2_CLIENT_CREDENTIALS vault secret for ConnectorInstance ${connectorInstanceId} is missing clientId`);
    }
    if (typeof clientSecret !== 'string' || !clientSecret) {
      throw new BadRequestException(`generic_http OAUTH2_CLIENT_CREDENTIALS vault secret for ConnectorInstance ${connectorInstanceId} is missing clientSecret`);
    }
    const meta = (instance.metadata ?? {}) as { tokenUrl?: unknown; scopes?: unknown };
    if (typeof meta.tokenUrl !== 'string' || !meta.tokenUrl) {
      throw new BadRequestException(`generic_http OAUTH2_CLIENT_CREDENTIALS ConnectorInstance ${connectorInstanceId} metadata.tokenUrl is missing or not a string`);
    }
    const scopes = typeof meta.scopes === 'string' && meta.scopes ? meta.scopes : undefined;

    // svc mints the token JIT so the clientSecret never reaches the runner.
    // The user-supplied tokenUrl is SSRF-guarded inside the service before any
    // network egress. The resolved envelope carries only the short-lived token.
    const accessToken = await this.genericHttpToken.mintClientCredentials({
      clientId,
      clientSecret,
      tokenUrl: meta.tokenUrl,
      scopes,
    });
    return { accessToken };
  }

  private materialiseRedisConnection(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedRedisConnectionCredentials {
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

    const schema = this.connectorRegistry.tryGetSchema('redis-streams');
    if (!schema) {
      throw new BadRequestException('No credential schema registered for vendor "redis-streams"');
    }

    const host = requireFieldFromMerged(connectorInstanceId, schema, merged, 'host');

    // port is stored as a string from the form; coerce to number.
    const portRaw = merged.port;
    const port = typeof portRaw === 'number' ? portRaw : parseInt(String(portRaw), 10);
    if (isNaN(port) || port < 1 || port > 65535) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId}: port must be a number between 1 and 65535`);
    }

    // username is optional (Redis 6+ ACL)
    const usernameRaw = merged.username;
    const username = typeof usernameRaw === 'string' && usernameRaw.trim() ? usernameRaw : undefined;

    // password is optional — stored in Vault (type=password)
    const passwordRaw = merged.password;
    const password = typeof passwordRaw === 'string' && passwordRaw ? passwordRaw : undefined;

    // db is stored as string from the form; coerce to number, default 0
    const dbRaw = merged.db;
    const db = typeof dbRaw === 'number' ? dbRaw : parseInt(typeof dbRaw === 'string' ? dbRaw : '0', 10);
    if (isNaN(db) || db < 0 || db > 15) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId}: db must be a number between 0 and 15`);
    }

    // ssl is stored as a string 'true'/'false' from the select field; coerce to boolean.
    const sslRaw = merged.ssl;
    const ssl = sslRaw === 'true' || sslRaw === true;

    // caCert is optional — only present for self-signed / private CA setups.
    const caCertRaw = merged.caCert;
    const caCert = typeof caCertRaw === 'string' && caCertRaw.trim() ? caCertRaw : undefined;

    return {
      host,
      port,
      ...(username !== undefined ? { username } : {}),
      ...(password !== undefined ? { password } : {}),
      db,
      ssl,
      ...(caCert !== undefined ? { caCert } : {}),
    };
  }

  private materialiseRabbitMqUserpass(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedRabbitMqUserpassCredentials {
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

    const schema = this.connectorRegistry.tryGetSchema('rabbitmq');
    if (!schema) {
      throw new BadRequestException('No credential schema registered for vendor "rabbitmq"');
    }

    const host = requireFieldFromMerged(connectorInstanceId, schema, merged, 'host');
    const username = requireFieldFromMerged(connectorInstanceId, schema, merged, 'username');
    const password = requireFieldFromMerged(connectorInstanceId, schema, merged, 'password');
    const vhost = requireFieldFromMerged(connectorInstanceId, schema, merged, 'vhost');

    // port is stored as a string from the form; coerce to number.
    const portRaw = merged.port;
    const port = typeof portRaw === 'number' ? portRaw : parseInt(String(portRaw), 10);
    if (isNaN(port) || port < 1 || port > 65535) {
      throw new BadRequestException(`ConnectorInstance ${connectorInstanceId}: port must be a number between 1 and 65535`);
    }

    // ssl is stored as a string 'true'/'false' from the select field; coerce to boolean.
    const sslRaw = merged.ssl;
    const ssl = sslRaw === 'true' || sslRaw === true;

    // caCert is optional — only present for self-signed / private CA setups.
    const caCertRaw = merged.caCert;
    const caCert = typeof caCertRaw === 'string' && caCertRaw.trim() ? caCertRaw : undefined;

    return {
      host,
      port,
      username,
      password,
      vhost,
      ssl,
      ...(caCert !== undefined ? { caCert } : {}),
    };
  }

  /**
   * Materialise Marketo OAuth2 (client_credentials) credentials.
   *
   * Vault payload: `{ clientSecret }` — only the secret is persisted.
   * Instance metadata: `{ munchkinId, clientId }` — non-secret identifiers.
   *
   * The accessToken is minted JIT via GET /identity/oauth/token on every
   * resolution call. It is NOT stored in Vault. Tokens are 1-hour lived and
   * are generated fresh for every flow run.
   *
   * The Vault payload and instance.metadata are merged defensively — Vault
   * wins on any collision so a regression that double-stores the secret
   * can never leak the metadata copy.
   */
  /**
   * Classify a JIT token-mint failure (M16). The token services throw a plain
   * Error whose message encodes the failure cause:
   *   - "Unable to reach …"          → transport/network failure (transient)
   *   - "returned HTTP 5xx"          → upstream IdP outage           (transient)
   *   - "returned HTTP 4xx" / other  → genuine invalid-cred / config (caller's fault)
   *
   * Transient failures must surface as 503 (retryable) so a downstream run
   * retries rather than permanently failing on a momentary IdP blip; genuine
   * credential problems stay 400. Never reuses `err` as the cause (it may carry
   * the secret in its message) — we rebuild a redacted message upstream already.
   */
  private throwClassifiedMintError(vendor: string, connectorInstanceId: string, err: unknown): never {
    const msg = err instanceof Error ? err.message : String(err);
    if (isTransientMintError(err)) {
      throw new ServiceUnavailableException(`${vendor} token mint temporarily unavailable for ConnectorInstance ${connectorInstanceId}: ${msg}`);
    }
    throw new BadRequestException(`${vendor} token mint failed for ConnectorInstance ${connectorInstanceId}: ${msg}`);
  }

  private async materialiseMarketoOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): Promise<ResolvedMarketoOAuth2Credentials> {
    // munchkinId and clientId are non-secret → live on instance.metadata
    // clientSecret is type=password → lives in Vault (parsed payload)
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

    if (typeof merged.munchkinId !== 'string' || !merged.munchkinId) {
      throw new BadRequestException(`Marketo ConnectorInstance ${connectorInstanceId} is missing munchkinId on metadata`);
    }
    if (typeof merged.clientId !== 'string' || !merged.clientId) {
      throw new BadRequestException(`Marketo ConnectorInstance ${connectorInstanceId} is missing clientId on metadata`);
    }
    if (typeof merged.clientSecret !== 'string' || !merged.clientSecret) {
      throw new BadRequestException(`Marketo vault secret for ConnectorInstance ${connectorInstanceId} is missing clientSecret`);
    }

    // Mint a fresh access token JIT — valid for ~1 hour (Marketo spec).
    // Never persisted in Vault; generated on every resolve call.
    let accessToken: string;
    try {
      accessToken = await this.marketoToken.mintToken(merged.munchkinId, merged.clientId, merged.clientSecret);
    } catch (err) {
      this.throwClassifiedMintError('Marketo', connectorInstanceId, err);
    }

    // clientSecret stays in svc (Vault) — never forwarded to the runner.
    return {
      munchkinId: merged.munchkinId,
      clientId: merged.clientId,
      accessToken,
    };
  }

  /**
   * PayPal OAuth2 (client_credentials) materialiser.
   *
   * environment ('sandbox'|'live') and clientId are non-secret → live on instance.metadata.
   * clientSecret (type=password) lives in Vault via SecretRef.
   * accessToken is minted JIT via HTTP Basic — NOT persisted in Vault.
   *
   * Merge defensively: Vault wins on any collision so a regression that double-stores
   * a secret can never leak the metadata copy.
   */
  private async materialisePaypalOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): Promise<ResolvedPaypalOAuth2Credentials> {
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

    if (typeof merged.environment !== 'string' || (merged.environment !== 'sandbox' && merged.environment !== 'live')) {
      throw new BadRequestException(`PayPal OAuth2 ConnectorInstance ${connectorInstanceId} is missing or invalid \`environment\` on metadata (must be "sandbox" or "live")`);
    }
    const environment = merged.environment;

    if (typeof merged.clientId !== 'string' || !merged.clientId) {
      throw new BadRequestException(`PayPal OAuth2 ConnectorInstance ${connectorInstanceId} is missing \`clientId\` on metadata`);
    }
    if (typeof merged.clientSecret !== 'string' || !merged.clientSecret) {
      throw new BadRequestException(`PayPal OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing \`clientSecret\``);
    }

    // Mint a fresh access token JIT — valid for ~9 hours (PayPal spec).
    // Never persisted in Vault; generated on every resolve call.
    let accessToken: string;
    try {
      accessToken = await this.paypalToken.mintToken(environment, merged.clientId, merged.clientSecret);
    } catch (err) {
      this.throwClassifiedMintError('PayPal', connectorInstanceId, err);
    }

    // clientSecret is intentionally NOT returned — it stays in svc (Vault).
    // The runner receives only the short-lived JIT-minted accessToken.
    return {
      environment,
      clientId: merged.clientId,
      accessToken,
    };
  }

  /**
   * Pinterest OAuth2 (authorization-code) materialiser.
   *
   * username is non-secret and lives on instance.metadata (written by the OAuth
   * callback from GET /v5/user_account post-token-exchange).
   * accessToken and refreshToken (both type=password) live in Vault.
   * For authz-code: tokens pass through directly — NOT minted JIT.
   *
   * QUIRK: Pinterest does NOT expose a stable numeric user id. username CAN CHANGE
   * if the user renames their Pinterest account. Treat it as a display hint only.
   */
  private materialisePinterestOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedPinterestOAuth2Credentials {
    // Merge defensively; Vault wins on any collision so a regression that
    // double-stores a token can never leak the metadata copy.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

    if (typeof merged.username !== 'string' || !merged.username) {
      throw new BadRequestException(`Pinterest OAuth2 ConnectorInstance ${connectorInstanceId} is missing username on metadata`);
    }
    if (typeof merged.accessToken !== 'string' || !merged.accessToken) {
      throw new BadRequestException(`Pinterest OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
    }
    if (typeof merged.refreshToken !== 'string' || !merged.refreshToken) {
      throw new BadRequestException(`Pinterest OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing refreshToken`);
    }

    return {
      username: merged.username,
      accessToken: merged.accessToken,
      refreshToken: merged.refreshToken,
    };
  }

  /**
   * RingCentral OAuth2 (authorization-code) materialiser.
   *
   * environment ('sandbox'|'production'), accountId, and extensionId are non-secret
   * → live on instance.metadata (written by the OAuth callback after calling
   * GET /restapi/v1.0/account/~/extension/~).
   * accessToken and refreshToken (both type=password) live in Vault.
   * For authz-code: tokens pass through directly — NOT minted JIT.
   *
   * Merge defensively; Vault wins on any collision.
   */
  private materialiseRingcentralOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedRingcentralOAuth2Credentials {
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

    if (typeof merged.environment !== 'string' || !['sandbox', 'production'].includes(merged.environment)) {
      throw new BadRequestException(`RingCentral OAuth2 ConnectorInstance ${connectorInstanceId} is missing or invalid \`environment\` on metadata (must be "sandbox" or "production")`);
    }
    const environment = merged.environment as 'sandbox' | 'production';

    if (typeof merged.accountId !== 'string' || !merged.accountId) {
      throw new BadRequestException(`RingCentral OAuth2 ConnectorInstance ${connectorInstanceId} is missing accountId on metadata`);
    }
    if (typeof merged.extensionId !== 'string' || !merged.extensionId) {
      throw new BadRequestException(`RingCentral OAuth2 ConnectorInstance ${connectorInstanceId} is missing extensionId on metadata`);
    }
    if (typeof merged.accessToken !== 'string' || !merged.accessToken) {
      throw new BadRequestException(`RingCentral OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
    }
    if (typeof merged.refreshToken !== 'string' || !merged.refreshToken) {
      throw new BadRequestException(`RingCentral OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing refreshToken`);
    }

    return {
      environment,
      accountId: merged.accountId,
      extensionId: merged.extensionId,
      accessToken: merged.accessToken,
      refreshToken: merged.refreshToken,
    };
  }

  /**
   * SFMC OAuth2 (client_credentials) materialiser.
   *
   * subdomain (TSSD) and clientId are non-secret → live on instance.metadata.
   * clientSecret (type=password) lives in Vault via SecretRef.
   * accessToken and restInstanceUrl are minted JIT via POST /v2/token — NOT persisted in Vault.
   * restInstanceUrl comes from the token response and is the per-tenant REST API base URL.
   *
   * Merge defensively: Vault wins on any collision so a regression that double-stores
   * a secret can never leak the metadata copy.
   */
  private async materialiseSfmcOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): Promise<ResolvedSfmcOAuth2Credentials> {
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

    if (typeof merged.subdomain !== 'string' || !merged.subdomain) {
      throw new BadRequestException(`SFMC ConnectorInstance ${connectorInstanceId} is missing subdomain on metadata`);
    }
    if (typeof merged.clientId !== 'string' || !merged.clientId) {
      throw new BadRequestException(`SFMC ConnectorInstance ${connectorInstanceId} is missing clientId on metadata`);
    }
    if (typeof merged.clientSecret !== 'string' || !merged.clientSecret) {
      throw new BadRequestException(`SFMC vault secret for ConnectorInstance ${connectorInstanceId} is missing clientSecret`);
    }

    // Mint a fresh access token JIT — also returns restInstanceUrl.
    // Neither value is persisted in Vault; generated on every resolve call.
    let accessToken: string;
    let restInstanceUrl: string;
    try {
      ({ accessToken, restInstanceUrl } = await this.sfmcToken.mintToken(merged.subdomain, merged.clientId, merged.clientSecret));
    } catch (err) {
      this.throwClassifiedMintError('SFMC', connectorInstanceId, err);
    }

    return {
      subdomain: merged.subdomain,
      clientId: merged.clientId,
      accessToken,
      restInstanceUrl,
    };
  }

  /**
   * Paylocity client_credentials OAuth2 materialiser.
   *
   * companyId and clientId are non-secret and live on instance.metadata
   * (written at credential-save time by splitViaSchema).
   * clientSecret (type=password) lives in Vault.
   * accessToken is minted JIT — NOT persisted.
   *
   * There is NO per-customer subdomain. Token endpoint:
   *   POST https://api.paylocity.com/IdentityServer/connect/token
   *   Authorization: Basic base64(clientId:clientSecret)
   *   Body: grant_type=client_credentials&scope=WebLinkAPI
   */
  private async materialisePaylocityOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): Promise<ResolvedPaylocityOAuth2Credentials> {
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

    if (typeof merged.companyId !== 'string' || !merged.companyId) {
      throw new BadRequestException(`Paylocity ConnectorInstance ${connectorInstanceId} is missing companyId on metadata`);
    }
    if (typeof merged.clientId !== 'string' || !merged.clientId) {
      throw new BadRequestException(`Paylocity ConnectorInstance ${connectorInstanceId} is missing clientId on metadata`);
    }
    if (typeof merged.clientSecret !== 'string' || !merged.clientSecret) {
      throw new BadRequestException(`Paylocity vault secret for ConnectorInstance ${connectorInstanceId} is missing clientSecret`);
    }

    // Mint a fresh access token JIT — tokens are short-lived.
    // Never persisted in Vault; generated on every resolve call.
    let accessToken: string;
    try {
      accessToken = await this.paylocityToken.mintToken(merged.clientId, merged.clientSecret);
    } catch (err) {
      this.throwClassifiedMintError('Paylocity', connectorInstanceId, err);
    }

    // clientSecret stays in svc (Vault) — never forwarded to the runner.
    return {
      companyId: merged.companyId,
      clientId: merged.clientId,
      accessToken,
    };
  }

  /**
   * Cvent client_credentials OAuth2 materialiser.
   *
   * clientId is non-secret and lives on instance.metadata (written at credential-save
   * time by splitViaSchema). clientSecret (type=password) lives in Vault.
   * accessToken is minted JIT — NOT persisted.
   *
   * Fixed token endpoint (same for all customers — NO per-tenant subdomain):
   *   POST https://api-platform.cvent.com/ea/oauth2/token
   *   Authorization: Basic base64(clientId:clientSecret)
   *   Body: grant_type=client_credentials&scope=read_event_basic read_attendee_basic
   */
  private async materialiseCventOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): Promise<ResolvedCventOAuth2Credentials> {
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

    if (typeof merged.clientId !== 'string' || !merged.clientId) {
      throw new BadRequestException(`Cvent ConnectorInstance ${connectorInstanceId} is missing clientId on metadata`);
    }
    if (typeof merged.clientSecret !== 'string' || !merged.clientSecret) {
      throw new BadRequestException(`Cvent vault secret for ConnectorInstance ${connectorInstanceId} is missing clientSecret`);
    }

    // Mint a fresh access token JIT — tokens are short-lived.
    // Never persisted in Vault; generated on every resolve call.
    let accessToken: string;
    try {
      accessToken = await this.cventToken.mintToken(merged.clientId, merged.clientSecret);
    } catch (err) {
      this.throwClassifiedMintError('Cvent', connectorInstanceId, err);
    }

    // clientSecret stays in svc (Vault) — never forwarded to the runner.
    return {
      clientId: merged.clientId,
      accessToken,
    };
  }

  private async materialiseCoupaOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): Promise<ResolvedCoupaOAuth2Credentials> {
    // instanceName and clientId are non-secret → instance.metadata
    // clientSecret is type=password → Vault (parsed)
    // Merge defensively; Vault wins on collision.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

    if (typeof merged.instanceName !== 'string' || !merged.instanceName) {
      throw new BadRequestException(`Coupa ConnectorInstance ${connectorInstanceId} is missing instanceName on metadata`);
    }
    if (typeof merged.clientId !== 'string' || !merged.clientId) {
      throw new BadRequestException(`Coupa ConnectorInstance ${connectorInstanceId} is missing clientId on metadata`);
    }
    if (typeof merged.clientSecret !== 'string' || !merged.clientSecret) {
      throw new BadRequestException(`Coupa vault secret for ConnectorInstance ${connectorInstanceId} is missing clientSecret`);
    }

    // Mint a fresh access token JIT — tokens are short-lived.
    // Never persisted in Vault; generated on every resolve call.
    // CoupaTokenService.mintToken applies the SSRF-guard regex on instanceName
    // before constructing any URL.
    let accessToken: string;
    try {
      accessToken = await this.coupaToken.mintToken(merged.instanceName, merged.clientId, merged.clientSecret);
    } catch (err) {
      this.throwClassifiedMintError('Coupa', connectorInstanceId, err);
    }

    // clientSecret stays in svc (Vault) — never forwarded to the runner.
    return {
      instanceName: merged.instanceName,
      clientId: merged.clientId,
      accessToken,
    };
  }

  private materialiseAzureCosmos(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedAzureCosmosCredentials {
    // endpoint is type=text in the credential schema → instance.metadata (non-sensitive).
    // key is type=password → Vault payload (parsed). Vault wins on collision so a
    // regression that double-stores the key can never leak the metadata copy.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

    if (typeof merged.endpoint !== 'string' || !merged.endpoint) {
      throw new BadRequestException(`Azure Cosmos DB ConnectorInstance ${connectorInstanceId} is missing endpoint on metadata`);
    }
    if (typeof merged.key !== 'string' || !merged.key) {
      throw new BadRequestException(`Azure Cosmos DB vault secret for ConnectorInstance ${connectorInstanceId} is missing key`);
    }

    return {
      endpoint: merged.endpoint,
      key: merged.key,
    };
  }

  /**
   * Domo OAuth2 (client_credentials) materialiser.
   *
   * clientId is non-secret → instance.metadata.
   * clientSecret is type=password → Vault payload (parsed).
   * accessToken is minted JIT — never persisted in Vault.
   *
   * Fixed token endpoint: https://api.domo.com/oauth/token (NO per-tenant subdomain).
   * NO SSRF guard needed.
   */
  private async materialiseDomoOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): Promise<ResolvedDomoOAuth2Credentials> {
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

    if (typeof merged.clientId !== 'string' || !merged.clientId) {
      throw new BadRequestException(`Domo ConnectorInstance ${connectorInstanceId} is missing clientId on metadata`);
    }
    if (typeof merged.clientSecret !== 'string' || !merged.clientSecret) {
      throw new BadRequestException(`Domo vault secret for ConnectorInstance ${connectorInstanceId} is missing clientSecret`);
    }

    // Mint a fresh access token JIT — tokens are short-lived.
    // Never persisted in Vault; generated on every resolve call.
    let accessToken: string;
    try {
      accessToken = await this.domoToken.mintToken(merged.clientId, merged.clientSecret);
    } catch (err) {
      this.throwClassifiedMintError('Domo', connectorInstanceId, err);
    }

    // clientSecret stays in svc (Vault) — never forwarded to the runner.
    return {
      clientId: merged.clientId,
      accessToken,
    };
  }

  /**
   * SugarCRM OAuth2 (password grant) materialiser.
   *
   * instanceUrl + username + clientId are non-secret → instance.metadata.
   * password is type=password → Vault payload (parsed).
   * clientSecret is type=password → Vault payload (parsed, optional — defaults to '').
   * accessToken is minted JIT — never persisted in Vault.
   *
   * Token endpoint: POST {instanceUrl}/rest/v11/oauth2/token
   * SSRF guard on instanceUrl: enforced at svc validate time via enforceSchemaRegisteredUrlSsrfGuard.
   */
  private async materialiseSugarcrmOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): Promise<ResolvedSugarcrmOAuth2Credentials> {
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

    if (typeof merged.instanceUrl !== 'string' || !merged.instanceUrl) {
      throw new BadRequestException(`SugarCRM ConnectorInstance ${connectorInstanceId} is missing instanceUrl on metadata`);
    }
    if (typeof merged.username !== 'string' || !merged.username) {
      throw new BadRequestException(`SugarCRM ConnectorInstance ${connectorInstanceId} is missing username on metadata`);
    }
    if (typeof merged.password !== 'string' || !merged.password) {
      throw new BadRequestException(`SugarCRM vault secret for ConnectorInstance ${connectorInstanceId} is missing password`);
    }

    const clientId = typeof merged.clientId === 'string' && merged.clientId ? merged.clientId : 'sugar';
    const clientSecret = typeof merged.clientSecret === 'string' ? merged.clientSecret : '';

    // Mint a fresh access token JIT — tokens are short-lived.
    // Never persisted in Vault; generated on every resolve call.
    let accessToken: string;
    try {
      accessToken = await this.sugarcrmToken.mintToken(merged.instanceUrl, merged.username, merged.password, clientId, clientSecret);
    } catch (err) {
      this.throwClassifiedMintError('SugarCRM', connectorInstanceId, err);
    }

    return {
      instanceUrl: merged.instanceUrl,
      username: merged.username,
      clientId,
      accessToken,
    };
  }

  /**
   * ZoomInfo PKI / JWT materialiser.
   *
   * username + clientId are non-secret → instance.metadata.
   * privateKey is type=pem → Vault payload (parsed).
   * accessToken is minted JIT via RS256 JWT → POST /authenticate — never persisted in Vault.
   *
   * Fixed authentication endpoint: https://api.zoominfo.com/authenticate
   * Fixed API base: https://api.zoominfo.com
   * NO SSRF guard needed — host is fixed to api.zoominfo.com.
   */
  private async materialiseZoominfoPki(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): Promise<ResolvedZoominfoPkiCredentials> {
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

    if (typeof merged.username !== 'string' || !merged.username) {
      throw new BadRequestException(`ZoomInfo ConnectorInstance ${connectorInstanceId} is missing username on metadata`);
    }
    if (typeof merged.clientId !== 'string' || !merged.clientId) {
      throw new BadRequestException(`ZoomInfo ConnectorInstance ${connectorInstanceId} is missing clientId on metadata`);
    }
    if (typeof merged.privateKey !== 'string' || !merged.privateKey) {
      throw new BadRequestException(`ZoomInfo vault secret for ConnectorInstance ${connectorInstanceId} is missing privateKey`);
    }

    // Mint a fresh access token JIT via PKI / JWT authentication.
    // Never persisted in Vault; generated on every resolve call.
    // SECURITY: privateKey is passed directly to ZoominfoTokenService.mintToken which
    // consumes it via node:crypto — it is never logged or included in error messages.
    let accessToken: string;
    try {
      accessToken = await this.zoominfoToken.mintToken(merged.username, merged.clientId, merged.privateKey);
    } catch (err) {
      this.throwClassifiedMintError('ZoomInfo', connectorInstanceId, err);
    }

    return {
      username: merged.username,
      clientId: merged.clientId,
      accessToken,
    };
  }

  /**
   * Anaplan Basic-auth JIT token minting materialiser.
   *
   * username is non-secret → instance.metadata.
   * password is type=password → Vault payload (parsed).
   * accessToken is minted JIT via POST to https://auth.anaplan.com/token/authenticate
   * using Authorization: Basic base64(username:password) — NEVER persisted in Vault.
   *
   * Fixed authentication endpoint: https://auth.anaplan.com/token/authenticate
   * Fixed API base: https://api.anaplan.com/2/0
   * NO SSRF guard needed — hosts are fixed to anaplan.com.
   *
   * SECURITY: password is passed directly to AnaplanTokenService.mintToken which
   * consumes it inline — it is never logged or included in error messages.
   */
  private async materialiseAnaplanBasic(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): Promise<ResolvedAnaplanBasicCredentials> {
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

    if (typeof merged.username !== 'string' || !merged.username) {
      throw new BadRequestException(`Anaplan ConnectorInstance ${connectorInstanceId} is missing username on metadata`);
    }
    if (typeof merged.password !== 'string' || !merged.password) {
      throw new BadRequestException(`Anaplan vault secret for ConnectorInstance ${connectorInstanceId} is missing password`);
    }

    // Mint a fresh AnaplanAuthToken JIT — tokens are short-lived.
    // Never persisted in Vault; generated on every resolve call.
    // SECURITY: password is passed directly to AnaplanTokenService.mintToken which
    // consumes it inline — it is never logged or included in error messages.
    let accessToken: string;
    try {
      accessToken = await this.anaplanToken.mintToken(merged.username, merged.password);
    } catch (err) {
      this.throwClassifiedMintError('Anaplan', connectorInstanceId, err);
    }

    return {
      username: merged.username,
      accessToken,
    };
  }

  /**
   * Resolve an LDAP simple-bind ConnectorInstance (authType=LDAP_BIND).
   *
   * url + bindDN come from instance.metadata (type=text/url, non-secret).
   * bindPassword comes from the Vault payload (type=password, secret).
   *
   * No JIT token mint — bindPassword reaches the runner directly so it
   * can perform the LDAP bind itself. This follows the API_KEY / direct-
   * secret-pass-through pattern.
   *
   * SECURITY: bindPassword MUST NOT appear in any log or error message.
   * Use the `requireFieldFromMerged` helper which only records the field
   * key and storage location on failure.
   */
  private materialiseLdapBind(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedLdapBindCredentials {
    const schema = this.connectorRegistry.getSchema('ldap');
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

    const url = requireFieldFromMerged(connectorInstanceId, schema, merged, 'url');
    const bindDN = requireFieldFromMerged(connectorInstanceId, schema, merged, 'bindDN');
    const bindPassword = requireFieldFromMerged(connectorInstanceId, schema, merged, 'bindPassword');

    return { url, bindDN, bindPassword };
  }

  /**
   * Materialise AdRoll (NextRoll) OAuth2 credentials.
   *
   * advertisableEid is non-secret → lives on instance.metadata (written by the OAuth
   * callback after calling GET /api/v1/organization/get_advertisables). accessToken and
   * refreshToken (type=password) live in Vault. Merge defensively; Vault wins on any
   * collision so a regression that double-stores a token can never leak the metadata copy.
   *
   * Note: clientId (also stored in metadata as the ?apikey= param) is NOT included in the
   * resolved credentials envelope because the runner reads ADROLL_CLIENT_ID from the
   * platform env var directly. The metadata copy is only a convenience for UX display.
   */
  private materialiseAdrollOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): ResolvedAdrollOAuth2Credentials {
    // metadata first, Vault overwrites on any collision (defense-in-depth).
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

    if (typeof merged.advertisableEid !== 'string' || !merged.advertisableEid) {
      throw new BadRequestException(`AdRoll OAuth2 ConnectorInstance ${connectorInstanceId} is missing advertisableEid on metadata`);
    }
    if (typeof merged.accessToken !== 'string' || !merged.accessToken) {
      throw new BadRequestException(`AdRoll OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing accessToken`);
    }
    // Validate the refresh token is present (confirms a complete OAuth handshake
    // was persisted) but do NOT forward it to the runner — see the P2 note on
    // ResolvedAdrollOAuth2Credentials. It stays Vault-side for v2 refresh.
    if (typeof merged.refreshToken !== 'string' || !merged.refreshToken) {
      throw new BadRequestException(`AdRoll OAuth2 vault secret for ConnectorInstance ${connectorInstanceId} is missing refreshToken`);
    }

    return {
      advertisableEid: merged.advertisableEid,
      accessToken: merged.accessToken,
    };
  }

  /**
   * OneLogin OAuth2 (client_credentials) materialiser.
   *
   * subdomain and clientId are non-secret → instance.metadata.
   * clientSecret is type=password → Vault payload (parsed).
   * accessToken is minted JIT — never persisted in Vault.
   *
   * Token endpoint: POST https://{subdomain}.onelogin.com/auth/oauth2/v2/token
   * Authorization: Basic base64("{clientId}:{clientSecret}")
   *
   * SSRF guard: OneloginTokenService.mintToken validates the subdomain regex
   * before constructing any URL (defense-in-depth alongside the svc
   * enforceSchemaRegisteredUrlSsrfGuard case for 'onelogin').
   */
  private async materialiseOneloginOAuth2(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>): Promise<ResolvedOneloginOAuth2Credentials> {
    // subdomain and clientId are non-secret → instance.metadata
    // clientSecret is type=password → Vault (parsed)
    // Merge defensively; Vault wins on collision.
    const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

    if (typeof merged.subdomain !== 'string' || !merged.subdomain) {
      throw new BadRequestException(`OneLogin ConnectorInstance ${connectorInstanceId} is missing subdomain on metadata`);
    }
    if (typeof merged.clientId !== 'string' || !merged.clientId) {
      throw new BadRequestException(`OneLogin ConnectorInstance ${connectorInstanceId} is missing clientId on metadata`);
    }
    if (typeof merged.clientSecret !== 'string' || !merged.clientSecret) {
      throw new BadRequestException(`OneLogin vault secret for ConnectorInstance ${connectorInstanceId} is missing clientSecret`);
    }

    // Mint a fresh access token JIT — tokens are valid for 10 hours but we mint
    // fresh on every resolve call for simplicity. Never persisted in Vault.
    // OneloginTokenService.mintToken applies the SSRF-guard regex on subdomain
    // before constructing any URL.
    let accessToken: string;
    try {
      accessToken = await this.oneloginToken.mintToken(merged.subdomain, merged.clientId, merged.clientSecret);
    } catch (err) {
      this.throwClassifiedMintError('OneLogin', connectorInstanceId, err);
    }

    return {
      subdomain: merged.subdomain,
      clientId: merged.clientId,
      accessToken,
    };
  }
}
