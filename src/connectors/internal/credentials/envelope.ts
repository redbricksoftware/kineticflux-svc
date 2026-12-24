import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { ResolvedAdrollOAuth2Credentials } from './vendors/adroll.credentials.js';
import type { ResolvedAirtableOAuth2Credentials, ResolvedAirtablePatCredentials } from './vendors/airtable.credentials.js';
import type { ResolvedAnaplanBasicCredentials } from './vendors/anaplan.credentials.js';
import type { ResolvedApiKeyCredentials } from './vendors/api-key.credentials.js';
import type { ResolvedAwsAccessKeyCredentials, ResolvedAwsSnsCredentials } from './vendors/aws.credentials.js';
import type { ResolvedAzureBlobCredentials, ResolvedAzureCosmosCredentials } from './vendors/azure.credentials.js';
import type { ResolvedConnectwiseCredentials } from './vendors/connectwise.credentials.js';
import type { ResolvedContentfulCredentials } from './vendors/contentful.credentials.js';
import type { ResolvedCopperCredentials } from './vendors/copper.credentials.js';
import type { ResolvedCoupaOAuth2Credentials } from './vendors/coupa.credentials.js';
import type { ResolvedCventOAuth2Credentials } from './vendors/cvent.credentials.js';
import type { ResolvedDatabricksCredentials } from './vendors/databricks.credentials.js';
import type { ResolvedDiscordWebhookCredentials } from './vendors/discord.credentials.js';
import type { ResolvedDomoOAuth2Credentials } from './vendors/domo.credentials.js';
import type { ResolvedGenericHttpApiKeyCredentials, ResolvedGenericHttpBasicCredentials, ResolvedGenericHttpBearerCredentials, ResolvedGenericHttpOAuth2ClientCredentialsCredentials } from './vendors/generic-http.credentials.js';
import type { ResolvedGitHubAppCredentials, ResolvedGitHubPatCredentials } from './vendors/github.credentials.js';
import type { ResolvedGoogleOAuth2Credentials, ResolvedGoogleServiceAccountCredentials } from './vendors/google.credentials.js';
import type { ResolvedIntercomAccessTokenCredentials, ResolvedIntercomOAuth2Credentials } from './vendors/intercom.credentials.js';
import type { ResolvedJiraApiTokenCredentials, ResolvedJiraOAuth2Credentials } from './vendors/jira.credentials.js';
import type { ResolvedJobviteCredentials } from './vendors/jobvite.credentials.js';
import type { ResolvedKafkaSaslCredentials } from './vendors/kafka.credentials.js';
import type { ResolvedLdapBindCredentials } from './vendors/ldap.credentials.js';
import type { ResolvedLinearApiKeyCredentials, ResolvedLinearOAuth2Credentials } from './vendors/linear.credentials.js';
import type { ResolvedLinkedinOAuth2Credentials } from './vendors/linkedin.credentials.js';
import type { ResolvedMarketoOAuth2Credentials } from './vendors/marketo.credentials.js';
import type { ResolvedMcpBearerCredentials, ResolvedMcpNoneCredentials } from './vendors/mcp.credentials.js';
import type { ResolvedMicrosoftOAuth2Credentials } from './vendors/microsoft.credentials.js';
import type { ResolvedMongoDbCredentials } from './vendors/mongodb.credentials.js';
import type { ResolvedNotionInternalCredentials, ResolvedNotionOAuth2Credentials } from './vendors/notion.credentials.js';
import type { ResolvedOllamaCredentials } from './vendors/ollama.credentials.js';
import type { ResolvedOneloginOAuth2Credentials } from './vendors/onelogin.credentials.js';
import type { ResolvedPaylocityOAuth2Credentials } from './vendors/paylocity.credentials.js';
import type { ResolvedPaypalOAuth2Credentials } from './vendors/paypal.credentials.js';
import type { ResolvedPinterestOAuth2Credentials } from './vendors/pinterest.credentials.js';
import type { ResolvedQuickbooksOAuth2Credentials } from './vendors/quickbooks.credentials.js';
import type { ResolvedRabbitMqUserpassCredentials } from './vendors/rabbitmq.credentials.js';
import type { ResolvedRedisConnectionCredentials } from './vendors/redis.credentials.js';
import type { ResolvedRingcentralOAuth2Credentials } from './vendors/ringcentral.credentials.js';
import type { ResolvedS3Credentials } from './vendors/s3.credentials.js';
import type { ResolvedSalesforceCredentials } from './vendors/salesforce.credentials.js';
import type { ResolvedSendgridCredentials } from './vendors/sendgrid.credentials.js';
import type { ResolvedSentryCredentials } from './vendors/sentry.credentials.js';
import type { ResolvedSfmcOAuth2Credentials } from './vendors/sfmc.credentials.js';
import type { ResolvedSftpCredentials } from './vendors/sftp.credentials.js';
import type { ResolvedShopifyAccessTokenCredentials, ResolvedShopifyOAuth2Credentials } from './vendors/shopify.credentials.js';
import type { ResolvedSlackCredentials } from './vendors/slack.credentials.js';
import type { ResolvedSmtpCredentials } from './vendors/smtp.credentials.js';
import type { ResolvedSnowflakeKeypairCredentials, ResolvedSnowflakePasswordCredentials } from './vendors/snowflake.credentials.js';
import type { ResolvedSplunkCredentials } from './vendors/splunk.credentials.js';
import type { ResolvedMssqlCredentials, ResolvedMysqlCredentials, ResolvedPostgresCredentials } from './vendors/sql-databases.credentials.js';
import type { ResolvedSugarcrmOAuth2Credentials } from './vendors/sugarcrm.credentials.js';
import type { ResolvedTrelloCredentials } from './vendors/trello.credentials.js';
import type { ResolvedTwilioCredentials } from './vendors/twilio.credentials.js';
import type { ResolvedWoocommerceCredentials } from './vendors/woocommerce.credentials.js';
import type { ResolvedOutreachCredentials } from './vendors/outreach.credentials.js';
import type { ResolvedXeroOAuth2Credentials } from './vendors/xero.credentials.js';
import type { ResolvedZendeskApiTokenCredentials, ResolvedZendeskOAuth2Credentials } from './vendors/zendesk.credentials.js';
import type { ResolvedZohoCredentials } from './vendors/zoho.credentials.js';
import type { ResolvedZoomOAuth2Credentials } from './vendors/zoom.credentials.js';
import type { ResolvedZoominfoPkiCredentials } from './vendors/zoominfo.credentials.js';
import type { ResolvedYotpoApiKeyCredentials } from './vendors/yotpo.credentials.js';
import type { ResolvedShopwareCredentials } from './vendors/shopware.credentials.js';
import type { ResolvedHelpScoutCredentials } from './vendors/helpscout.credentials.js';
import type { ResolvedZuoraCredentials } from './vendors/zuora.credentials.js';
import type { ResolvedGreenhouseCredentials } from './vendors/greenhouse.credentials.js';
import type { ResolvedGustoOAuth2Credentials } from './vendors/gusto.credentials.js';
import type { ResolvedSquareOAuth2Credentials } from './vendors/square.credentials.js';
import type { ResolvedMondayOAuth2Credentials } from './vendors/monday.credentials.js';
import type { ResolvedDocusignOAuth2Credentials } from './vendors/docusign.credentials.js';

/**
 * Discriminated payload for the runner-facing
 * `GET /internal/connector-instances/:id/resolved-credentials` endpoint.
 *
 * The `authType` discriminator lets the runner-side
 * `connectorInstanceResolver` dispatch on shape without re-querying svc.
 *
 * Scope note: this file started as the SFTP connector's envelope (spec
 * meta/docs/superpowers/specs/2026-05-11-sftp-connector-design.md §3.7, still
 * the reference for the envelope's SHAPE and the runner-side dispatch contract)
 * and has since grown to cover the whole connector catalog — ~70 auth schemes.
 * Per-vendor field splits are documented on each arm below and in the matching
 * `vendors/<vendor>.credentials.ts`.
 */
export type ResolvedConnectorCredentialsEnvelope =
  | { authType: ConnectorAuthTypeENUM.S3_ACCESS_KEY; creds: ResolvedS3Credentials }
  | { authType: ConnectorAuthTypeENUM.SFTP; creds: ResolvedSftpCredentials }
  | { authType: ConnectorAuthTypeENUM.BOT_TOKEN; creds: ResolvedSlackCredentials }
  // No MTLS_OAUTH2 (ADP) member: ADP creds never materialise into a
  // runner-facing envelope — they're used only by AdpProxyService over mTLS.
  // Generic API_KEY arm (Stripe / HubSpot / Datadog / BambooHR / ServiceNow / …).
  // The generic_http arm below also uses API_KEY but is disambiguated by its
  // explicit `vendor: 'generic_http'` discriminator. The generic arm is the
  // dispatch target whenever connector.vendor !== 'generic_http' and no dedicated
  // vendor arm exists.
  //
  // SVC-BUG-319: `ResolvedApiKeyCredentials` is now `Record<string, unknown>` —
  // a SCHEMA-DRIVEN, arbitrary-keyed record of the vendor's credential fields
  // (was `{ apiKey }`, which dropped every other field of a multi-field vendor).
  // The runner's pass-through resolver forwards `creds` verbatim.
  //
  // envelope-1-2 (type-safety): `vendor?: undefined` is the DISCRIMINANT that
  // keeps the vendor-specific API_KEY arms below (jobvite/trello/copper/…/zoho/
  // yotpo) compiler-enforced. Because `ResolvedApiKeyCredentials` is the wide
  // `Record<string, unknown>` (SVC-BUG-319 — deliberately un-narrowed here),
  // WITHOUT this an object carrying a real `vendor: 'jobvite'` literal + a
  // WRONG creds shape would still be structurally assignable to THIS generic
  // arm (extra `vendor` allowed, any record accepted) and silently bypass its
  // dedicated arm's shape check. Requiring `vendor` to be absent/undefined here
  // forces every vendor-tagged object onto its vendor-specific arm, so a
  // materialiser returning the wrong `Resolved<Vendor>Credentials` is now a
  // COMPILE error rather than runtime-registry-precedence-only. This adds an
  // orthogonal discriminant ONLY — it does NOT re-narrow the widened record, so
  // SVC-BUG-319 stays intact. (Only the generic API_KEY arm needs this: it is
  // the sole vendorless arm whose authType is ALSO claimed by vendor arms.
  // BEARER/BASIC/NONE/OAUTH2_CLIENT_CREDENTIALS have NO vendorless arm — every
  // member carrying them already pins `vendor: 'generic_http'|'mcp'` — so they
  // are not subject to this subsumption and need no analogous guard.)
  | { authType: ConnectorAuthTypeENUM.API_KEY; vendor?: undefined; creds: ResolvedApiKeyCredentials }
  // Jobvite: two-field API_KEY (apiKey + apiSecret) — both password-typed,
  // both stored in Vault. Vendor-specific arm intercepts before the generic
  // API_KEY arm so apiSecret is not silently dropped.
  | { vendor: 'jobvite'; authType: ConnectorAuthTypeENUM.API_KEY; creds: ResolvedJobviteCredentials }
  // Trello: two-field API_KEY (apiKey + token) — both password-typed, both stored
  // in Vault. Generic arm drops token; vendor arm intercepts before fallthrough.
  | { vendor: 'trello'; authType: ConnectorAuthTypeENUM.API_KEY; creds: ResolvedTrelloCredentials }
  | { vendor: 'outreach'; authType: ConnectorAuthTypeENUM.API_KEY; creds: ResolvedOutreachCredentials }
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
  // baseUrl SSRF: the guard runs at egress (resolveCredentialsEnvelope →
  // CredentialSsrfGuardService; CONNSAVE-SSRF).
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
  | { authType: ConnectorAuthTypeENUM.SALESFORCE_CLIENT_CREDENTIALS; creds: ResolvedSalesforceCredentials }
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
  | { vendor: 'generic_http'; authType: ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS; creds: ResolvedGenericHttpOAuth2ClientCredentialsCredentials; expiresAt?: string }
  // MCP server: Bearer or unauthenticated. serverUrl lives on metadata;
  // optional token lives in Vault.
  | { vendor: 'mcp'; authType: ConnectorAuthTypeENUM.BEARER; creds: ResolvedMcpBearerCredentials }
  | { vendor: 'mcp'; authType: ConnectorAuthTypeENUM.NONE; creds: ResolvedMcpNoneCredentials }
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
  | { authType: ConnectorAuthTypeENUM.RINGCENTRAL_OAUTH2; creds: ResolvedRingcentralOAuth2Credentials; expiresAt?: string }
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
  // the generic parsed.apiKey. storeUrl SSRF: the guard runs at egress
  // (resolveCredentialsEnvelope → CredentialSsrfGuardService; CONNSAVE-SSRF). (S7 resolved.)
  // Audit ref: 2026-05-29-runner-connectors-security.md [CRITICAL]
  | { authType: ConnectorAuthTypeENUM.WOOCOMMERCE_API_KEY; creds: ResolvedWoocommerceCredentials }
  // Domo OAuth2 (client_credentials): two-field envelope — clientId lives on instance.metadata
  // (non-secret); clientSecret lives in Vault. accessToken is minted JIT during resolution
  // (NOT persisted in Vault). Fixed host api.domo.com — NO SSRF guard needed.
  | { authType: ConnectorAuthTypeENUM.DOMO_OAUTH2; creds: ResolvedDomoOAuth2Credentials }
  // SugarCRM OAuth2 (password grant): instanceUrl + username + clientId on instance.metadata
  // (non-secret); password + clientSecret in Vault. accessToken minted JIT during resolution.
  // instanceUrl is user-supplied → SSRF guard runs at egress (resolveCredentialsEnvelope →
  // CredentialSsrfGuardService; CONNSAVE-SSRF) + the runner client factory.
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
  // LDAP simple bind: url + bindDN live on instance.metadata (non-secret);
  // bindPassword is type=password (Vault) and IS forwarded — no JIT mint, the
  // runner performs the bind itself. Nothing is withheld.
  | { authType: ConnectorAuthTypeENUM.LDAP_BIND; creds: ResolvedLdapBindCredentials }
  // AdRoll OAuth2 (authorization-code): two-field runner envelope — advertisableEid lives on
  // instance.metadata (discovered from GET /api/v1/organization/get_advertisables post-exchange);
  // accessToken and refreshToken live in Vault (OAuth2 handshake-minted), but only the accessToken
  // is forwarded to the runner (the ~1-year refresh token stays svc-side — adroll-secrev P2).
  // Access tokens expire ~24 hours. Every API call also requires ?apikey={clientId}
  // (clientId stored non-secret on metadata, read by runner from the resolved envelope's metadata).
  | { authType: ConnectorAuthTypeENUM.ADROLL_OAUTH2; creds: ResolvedAdrollOAuth2Credentials }
  // OneLogin OAuth2 (client_credentials): three-field envelope — subdomain and
  // clientId live on instance.metadata (non-secret); clientSecret lives in Vault
  // and is WITHHELD from the runner. svc mints the accessToken JIT at resolve
  // time (never persisted in Vault) against {subdomain}.onelogin.com.
  | { authType: ConnectorAuthTypeENUM.ONELOGIN_OAUTH2; creds: ResolvedOneloginOAuth2Credentials }
  // Gusto: authorization-code OAuth2. companyUuid + environment from metadata,
  // accessToken refreshed svc-side on every near-expiry resolve. The SINGLE-USE
  // refreshToken is withheld from the runner (see gusto.credentials.ts).
  | { authType: ConnectorAuthTypeENUM.GUSTO_OAUTH2; creds: ResolvedGustoOAuth2Credentials }
  // Square: authorization-code OAuth2. merchantId + environment (+ optional
  // primary locationId) from metadata, accessToken refreshed svc-side. The
  // non-expiring refreshToken is withheld from the runner.
  | { authType: ConnectorAuthTypeENUM.SQUARE_OAUTH2; creds: ResolvedSquareOAuth2Credentials }
  // Monday.com: authorization-code OAuth2. Single-field envelope — monday's
  // access tokens are permanent and it issues NO refresh token, so there is
  // nothing to withhold and nothing to rotate. Exists alongside monday's
  // API_KEY arm because only an app/OAuth-created webhook gets JWT-signed
  // deliveries (see monday.credentials.ts).
  | { authType: ConnectorAuthTypeENUM.MONDAY_OAUTH2; creds: ResolvedMondayOAuth2Credentials }
  | { authType: ConnectorAuthTypeENUM.DOCUSIGN_OAUTH2; creds: ResolvedDocusignOAuth2Credentials }
  // Yotpo (class-1 async-mint, connector depth campaign): two-field API_KEY
  // (appKey from metadata + secretKey from Vault) PLUS a JIT-minted accessToken.
  // Vendor arm intercepts before the generic API_KEY fallthrough. UNLIKE the
  // cvent/domo/zoominfo JIT-mint arms above, secretKey is INTENTIONALLY still
  // forwarded — legacy-compat for the three existing typed yotpo components
  // that mint their own bearer client-side (see yotpo.credentials.ts doc).
  | { vendor: 'yotpo'; authType: ConnectorAuthTypeENUM.API_KEY; creds: ResolvedYotpoApiKeyCredentials }
  // Shopware: a token of 10 minutes. The runner keeps credentials for 15, but no longer than `expiresAt`, an ISO time.
  | { vendor: 'shopware'; authType: ConnectorAuthTypeENUM.API_KEY; creds: ResolvedShopwareCredentials; expiresAt: string }
  | { vendor: 'helpscout'; authType: ConnectorAuthTypeENUM.API_KEY; creds: ResolvedHelpScoutCredentials; expiresAt: string }
  | { vendor: 'zuora'; authType: ConnectorAuthTypeENUM.API_KEY; creds: ResolvedZuoraCredentials; expiresAt: string }
  | { vendor: 'greenhouse'; authType: ConnectorAuthTypeENUM.API_KEY; creds: ResolvedGreenhouseCredentials; expiresAt: string };

/**
 * Auth-types this endpoint will serve. Any other auth-type results in a
 * 400 — keeps the surface tight: the dispatcher on the runner-side only
 * knows these too. Typed `ReadonlySet<ConnectorAuthTypeENUM>` so a typo or a
 * dropped enum member is a compile error rather than a silent 400 at run time.
 *
 * Kept in parity with the materialiser registry in BOTH directions by
 * `credentials/registry.spec.ts` — forward (every member here resolves to a
 * materialiser or a facade fast path) and reverse (every registered
 * materialiser's authType is listed here).
 */
export const SUPPORTED_AUTH_TYPES: ReadonlySet<ConnectorAuthTypeENUM> = new Set([
  ConnectorAuthTypeENUM.S3_ACCESS_KEY,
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
  ConnectorAuthTypeENUM.SALESFORCE_CLIENT_CREDENTIALS,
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
  ConnectorAuthTypeENUM.GUSTO_OAUTH2,
  ConnectorAuthTypeENUM.SQUARE_OAUTH2,
  ConnectorAuthTypeENUM.MONDAY_OAUTH2,
  ConnectorAuthTypeENUM.DOCUSIGN_OAUTH2,
]);

// Re-exported for the runner-facing controller's Swagger response DTOs, which
// `implements` these two shapes (connectorInstanceInternal.controller.ts).
export type { ResolvedS3Credentials, ResolvedSftpCredentials };
