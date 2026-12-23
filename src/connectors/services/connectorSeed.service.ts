import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Connector } from '@kineticflux/shared-dto';
import { QueryFailedError, Repository } from 'typeorm';
import { ConnectorAuthTypeENUM, ConnectorCategoryENUM, ConnectorStatusENUM } from '@kineticflux/shared-dto';

type SeedConnector = Omit<Connector, 'connectorId' | 'standardFields'>;

/**
 * Exported so coverage invariants can enumerate the catalog. The one in
 * connectorInstance.service.spec.ts uses it to prove that every seeded vendor
 * carrying a revocable authType either owns a revocation arm or is explicitly
 * allow-listed as having no provider revoke endpoint — the check that would
 * have caught telegram inheriting Slack's arm.
 */
export const KNOWN_CONNECTORS: SeedConnector[] = [
  {
    vendor: 'adp',
    displayName: 'ADP',
    category: ConnectorCategoryENUM.HRIS,
    icon: 'adp-logo',
    authType: ConnectorAuthTypeENUM.MTLS_OAUTH2,
    allowedAuthTypes: [ConnectorAuthTypeENUM.MTLS_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.adp.com/',
    deprecationNote: null,
  },
  {
    vendor: 'system',
    displayName: 'System (built-in)',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'cog',
    authType: ConnectorAuthTypeENUM.NONE,
    allowedAuthTypes: [ConnectorAuthTypeENUM.NONE],
    status: ConnectorStatusENUM.GA,
    docsUrl: null,
    deprecationNote: null,
  },
  {
    vendor: 'anthropic',
    displayName: 'Anthropic',
    category: ConnectorCategoryENUM.LLM,
    icon: 'anthropic-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.anthropic.com/',
    deprecationNote: null,
  },
  {
    vendor: 'openai',
    displayName: 'OpenAI',
    category: ConnectorCategoryENUM.LLM,
    icon: 'openai-logo',
    // Shares the generic API_KEY arm with Stripe/HubSpot/Anthropic/etc.
    // Discrimination by vendor happens at the consuming component, not in
    // the resolver envelope (which carries shape, not identity).
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://platform.openai.com/docs/api-reference',
    deprecationNote: null,
  },
  {
    vendor: 'ollama',
    displayName: 'Ollama',
    category: ConnectorCategoryENUM.LLM,
    icon: 'ollama-logo',
    // OLLAMA_CONNECTION is the only authType in the catalog whose resolved
    // envelope has no Vault payload. baseUrl lives on instance.metadata; the
    // resolver short-circuits before the SecretRef lookup for this authType.
    authType: ConnectorAuthTypeENUM.OLLAMA_CONNECTION,
    allowedAuthTypes: [ConnectorAuthTypeENUM.OLLAMA_CONNECTION],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://github.com/ollama/ollama/blob/main/docs/api.md',
    deprecationNote: null,
  },
  {
    vendor: 'cohere',
    displayName: 'Cohere',
    category: ConnectorCategoryENUM.LLM,
    icon: 'cohere-logo',
    // Shares the generic API_KEY arm with Stripe/HubSpot/Anthropic/OpenAI/etc.
    // Discrimination by vendor happens at the consuming component (embedding,
    // rag), not in the resolver envelope.
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.cohere.com/',
    deprecationNote: null,
  },
  {
    vendor: 'huggingface',
    displayName: 'Hugging Face',
    category: ConnectorCategoryENUM.LLM,
    icon: 'huggingface-logo',
    // Shares the generic API_KEY arm with Cohere/Anthropic/OpenAI/etc.
    // Non-chat inference (embed/classify/generate) via the hf-inference
    // provider — discrimination happens at the consuming component, not in
    // the resolver envelope.
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://huggingface.co/docs/inference-providers/index',
    deprecationNote: null,
  },
  {
    vendor: 'deepgram',
    displayName: 'Deepgram',
    category: ConnectorCategoryENUM.LLM,
    icon: 'deepgram-logo',
    // API_KEY shape; runtime client sends `Authorization: Token <key>` (not
    // Bearer) — the per-component speech-to-text client knows the header form.
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.deepgram.com/',
    deprecationNote: null,
  },
  {
    vendor: 'elevenlabs',
    displayName: 'ElevenLabs',
    category: ConnectorCategoryENUM.LLM,
    icon: 'elevenlabs-logo',
    // API_KEY shape; runtime client sends a custom `xi-api-key: <key>` header
    // (neither Bearer nor Token) — handled inside the text-to-speech client.
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://elevenlabs.io/docs/api-reference/introduction',
    deprecationNote: null,
  },
  {
    vendor: 'twilio',
    displayName: 'Twilio',
    category: ConnectorCategoryENUM.COMMUNICATIONS,
    icon: 'twilio-logo',
    // Two-field shape (Account SID + Auth Token) authenticating via HTTP
    // Basic. Distinct envelope arm (TWILIO) because the public+secret pair
    // doesn't fit API_KEY's single-field shape.
    authType: ConnectorAuthTypeENUM.TWILIO,
    allowedAuthTypes: [ConnectorAuthTypeENUM.TWILIO],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://www.twilio.com/docs/sms',
    deprecationNote: null,
  },
  {
    vendor: 'aws-sns',
    displayName: 'AWS SNS',
    // AMAZON cloud-giant category (Phase 7 grouping) — alongside `s3`.
    category: ConnectorCategoryENUM.AMAZON,
    icon: 'aws-sns-logo',
    // Three-field shape (access key + secret + region). Distinct from
    // S3_ACCESS_KEY because SNS has no bucket field.
    authType: ConnectorAuthTypeENUM.AWS_SNS,
    allowedAuthTypes: [ConnectorAuthTypeENUM.AWS_SNS],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.aws.amazon.com/sns/latest/dg/sns-mobile-phone-number-as-subscriber.html',
    deprecationNote: null,
  },
  {
    vendor: 'discord',
    displayName: 'Discord',
    category: ConnectorCategoryENUM.COMMUNICATIONS,
    icon: 'discord-logo',
    // Single-secret shape (full webhook URL in Vault). The URL contains the
    // channel token; no header authentication at send time. testable:false
    // upstream because the only probe is "post a real message".
    authType: ConnectorAuthTypeENUM.DISCORD_WEBHOOK,
    allowedAuthTypes: [ConnectorAuthTypeENUM.DISCORD_WEBHOOK],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://discord.com/developers/docs/resources/webhook',
    deprecationNote: null,
  },
  {
    vendor: 'sftp',
    displayName: 'SFTP',
    category: ConnectorCategoryENUM.STORAGE,
    icon: 'server',
    authType: ConnectorAuthTypeENUM.SFTP,
    allowedAuthTypes: [ConnectorAuthTypeENUM.SFTP],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://www.rfc-editor.org/rfc/rfc4253',
    deprecationNote: null,
  },
  {
    vendor: 's3',
    displayName: 'Amazon S3 (and S3-compatible)',
    // Phase 7 cloud-giant re-categorization: was STORAGE; AMAZON now groups
    // it with future AWS services (SES, Bedrock, etc). Migration
    // 1780200000000 re-categorizes existing rows; this seed keeps fresh
    // DBs aligned.
    category: ConnectorCategoryENUM.AMAZON,
    icon: 's3-logo',
    authType: ConnectorAuthTypeENUM.S3_ACCESS_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.S3_ACCESS_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.aws.amazon.com/AmazonS3/latest/userguide/Welcome.html',
    deprecationNote: null,
  },
  {
    vendor: 'google',
    displayName: 'Google',
    // One vendor row covers every Google product (Gmail, Drive, future
    // Sheets/Calendar/GCS) — one OAuth consent flow grants any combination
    // of Google scopes against the same Google account. Per-component
    // catalog `category` (COMMUNICATIONS for Gmail, STORAGE for Gdrive) still
    // drives the palette grid; this row's category is the connector-catalog
    // grouping, which goes in the GOOGLE cloud-giant bucket.
    category: ConnectorCategoryENUM.GOOGLE,
    icon: 'google-logo',
    authType: ConnectorAuthTypeENUM.GOOGLE_OAUTH2,
    allowedAuthTypes: [ConnectorAuthTypeENUM.GOOGLE_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.google.com/identity/protocols/oauth2',
    deprecationNote: null,
  },
  {
    vendor: 'slack',
    displayName: 'Slack',
    category: ConnectorCategoryENUM.COMMUNICATIONS,
    icon: 'slack-logo',
    authType: ConnectorAuthTypeENUM.BOT_TOKEN,
    // OAUTH2 ships as a co-equal option behind the SLACK_CLIENT_ID env gate
    // (see docs/superpowers/specs/2026-05-17-slack-oauth-design.md). The web
    // modal hides the "Connect with Slack" button when the deployment hasn't
    // configured the platform Slack App, so leaving OAUTH2 in the catalog is
    // safe even on deployments that only use BOT_TOKEN.
    allowedAuthTypes: [ConnectorAuthTypeENUM.BOT_TOKEN, ConnectorAuthTypeENUM.OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://api.slack.com/apps',
    deprecationNote: null,
  },
  {
    vendor: 'stripe',
    displayName: 'Stripe',
    category: ConnectorCategoryENUM.FINANCE,
    icon: 'stripe-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://stripe.com/docs/api',
    deprecationNote: null,
  },
  {
    vendor: 'hubspot',
    displayName: 'HubSpot',
    category: ConnectorCategoryENUM.CRM_SALES,
    icon: 'hubspot-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.hubspot.com/docs/api/overview',
    deprecationNote: null,
  },
  {
    vendor: 'pipedrive',
    displayName: 'Pipedrive',
    category: ConnectorCategoryENUM.CRM_SALES,
    icon: 'pipedrive-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.pipedrive.com/docs/api/v1',
    deprecationNote: null,
  },
  {
    vendor: 'calendly',
    displayName: 'Calendly',
    category: ConnectorCategoryENUM.PROJECT_MANAGEMENT,
    icon: 'calendly-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.calendly.com/api-docs',
    deprecationNote: null,
  },
  {
    vendor: 'azure-blob',
    displayName: 'Azure Blob Storage',
    // Phase 7 cloud-giant re-categorization: was STORAGE; MICROSOFT now
    // groups it with future Azure / Microsoft Graph services. Migration
    // 1780200000000 re-categorizes existing rows; this seed keeps fresh
    // DBs aligned.
    category: ConnectorCategoryENUM.MICROSOFT,
    icon: 'azure-blob-logo',
    authType: ConnectorAuthTypeENUM.AZURE_BLOB_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.AZURE_BLOB_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://learn.microsoft.com/en-us/azure/storage/blobs/',
    deprecationNote: null,
  },
  {
    vendor: 'salesforce',
    displayName: 'Salesforce',
    category: ConnectorCategoryENUM.CRM_SALES,
    icon: 'salesforce-logo',
    authType: ConnectorAuthTypeENUM.SALESFORCE_CLIENT_CREDENTIALS,
    allowedAuthTypes: [ConnectorAuthTypeENUM.SALESFORCE_CLIENT_CREDENTIALS],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.salesforce.com/docs/atlas.en-us.api.meta/api/',
    deprecationNote: null,
  },
  {
    vendor: 'sendgrid',
    displayName: 'SendGrid',
    category: ConnectorCategoryENUM.COMMUNICATIONS,
    icon: 'sendgrid-logo',
    // Single-field Bearer API key. Distinct envelope arm (SENDGRID_API_KEY)
    // from the generic API_KEY so future fields can extend without affecting
    // unrelated consumers.
    authType: ConnectorAuthTypeENUM.SENDGRID_API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.SENDGRID_API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.sendgrid.com/api-reference',
    deprecationNote: null,
  },
  {
    vendor: 'smtp',
    displayName: 'SMTP',
    category: ConnectorCategoryENUM.COMMUNICATIONS,
    icon: 'mail',
    // Five-field generic-server credential (host/port/secure/username/password).
    // host/port/secure/username live in ConnectorInstance.metadata; password
    // splits to Vault via splitCredsByClassification.
    authType: ConnectorAuthTypeENUM.SMTP,
    allowedAuthTypes: [ConnectorAuthTypeENUM.SMTP],
    status: ConnectorStatusENUM.GA,
    docsUrl: null,
    deprecationNote: null,
  },
  {
    vendor: 'postgres',
    displayName: 'PostgreSQL',
    category: ConnectorCategoryENUM.DATA,
    icon: 'postgres-logo',
    // Six-field credential (host/port/database/username/password/ssl).
    // host/port/database/username/ssl live in ConnectorInstance.metadata;
    // password splits to Vault via splitCredsByClassification.
    authType: ConnectorAuthTypeENUM.POSTGRES_USERPASS,
    allowedAuthTypes: [ConnectorAuthTypeENUM.POSTGRES_USERPASS],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://www.postgresql.org/docs/',
    deprecationNote: null,
  },
  {
    vendor: 'mysql',
    displayName: 'MySQL',
    category: ConnectorCategoryENUM.DATA,
    icon: 'mysql-logo',
    // Six-field credential identical to postgres in shape; distinct envelope
    // arm so the runner dispatcher loads mysql2 rather than pg.
    authType: ConnectorAuthTypeENUM.MYSQL_USERPASS,
    allowedAuthTypes: [ConnectorAuthTypeENUM.MYSQL_USERPASS],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://dev.mysql.com/doc/',
    deprecationNote: null,
  },
  {
    vendor: 'mssql',
    displayName: 'Microsoft SQL Server',
    category: ConnectorCategoryENUM.DATA,
    icon: 'mssql-logo',
    // Six-field credential — server/port/database/username/encrypt live in
    // ConnectorInstance.metadata; password splits to Vault. `server` and
    // `encrypt` follow mssql idiom (the runner driver wants those keys).
    authType: ConnectorAuthTypeENUM.MSSQL_USERPASS,
    allowedAuthTypes: [ConnectorAuthTypeENUM.MSSQL_USERPASS],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://learn.microsoft.com/sql/',
    deprecationNote: null,
  },
  {
    vendor: 'zendesk',
    displayName: 'Zendesk',
    category: ConnectorCategoryENUM.SUPPORT,
    icon: 'zendesk-logo',
    // defaultAuthType stays ZENDESK_API_TOKEN for v1 (single-auth back-compat).
    // ZENDESK_OAUTH2 is available as a second option via the Connect with Zendesk
    // OAuth flow (T3 controller ships the grant endpoint).
    authType: ConnectorAuthTypeENUM.ZENDESK_API_TOKEN,
    allowedAuthTypes: [ConnectorAuthTypeENUM.ZENDESK_API_TOKEN, ConnectorAuthTypeENUM.ZENDESK_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.zendesk.com/api-reference/',
    deprecationNote: null,
  },
  {
    vendor: 'gcs',
    displayName: 'Google Cloud Storage',
    // Phase 7 cloud-giant categorization: GCS sits in the GOOGLE bucket
    // alongside Gmail, Drive. Individual component categories (e.g. STORAGE)
    // drive the palette grid; this connector-catalog row groups by vendor.
    category: ConnectorCategoryENUM.GOOGLE,
    icon: 'cloud-logo',
    // Two-field service-account credential (projectId + serviceAccountJson).
    // projectId lives in ConnectorInstance.metadata; serviceAccountJson
    // (type: 'file') routes to Vault via splitCredsByClassification.
    authType: ConnectorAuthTypeENUM.GOOGLE_SERVICE_ACCOUNT,
    allowedAuthTypes: [ConnectorAuthTypeENUM.GOOGLE_SERVICE_ACCOUNT],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://cloud.google.com/storage/docs',
    deprecationNote: null,
  },
  {
    vendor: 'bigquery',
    displayName: 'Google BigQuery',
    // Phase 7 cloud-giant categorization: BigQuery sits in the GOOGLE bucket
    // alongside GCS, Gmail, Drive.
    category: ConnectorCategoryENUM.DATA,
    icon: 'database-logo',
    // Two-field service-account credential (projectId + serviceAccountJson).
    // projectId lives in ConnectorInstance.metadata; serviceAccountJson
    // (type: 'file') routes to Vault via splitCredsByClassification.
    // Shares the GOOGLE_SERVICE_ACCOUNT auth type with GCS — no new resolver
    // arm needed, only vendor discrimination at the component level.
    authType: ConnectorAuthTypeENUM.GOOGLE_SERVICE_ACCOUNT,
    allowedAuthTypes: [ConnectorAuthTypeENUM.GOOGLE_SERVICE_ACCOUNT],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://cloud.google.com/bigquery/docs',
    deprecationNote: null,
  },
  {
    vendor: 'github',
    displayName: 'GitHub',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'github-logo',
    // Two auth modes: PAT (personal access token) and GitHub App (appId +
    // privateKey + installationId). GITHUB_PAT is the simpler default for
    // individual developers; GITHUB_APP is required for org-wide automation.
    authType: ConnectorAuthTypeENUM.GITHUB_PAT,
    allowedAuthTypes: [ConnectorAuthTypeENUM.GITHUB_PAT, ConnectorAuthTypeENUM.GITHUB_APP],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.github.com/en/rest',
    deprecationNote: null,
  },
  {
    vendor: 'generic_http',
    displayName: 'HTTP',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'globe',
    // The catalog default is NONE so the wizard step 2 has a sensible initial
    // radio state. The resolver reads instance.authType for actual dispatch;
    // connector.authType is unused for multi-auth vendors.
    authType: ConnectorAuthTypeENUM.NONE,
    allowedAuthTypes: [ConnectorAuthTypeENUM.NONE, ConnectorAuthTypeENUM.BEARER, ConnectorAuthTypeENUM.BASIC, ConnectorAuthTypeENUM.API_KEY, ConnectorAuthTypeENUM.OAUTH2_CLIENT_CREDENTIALS],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.mozilla.org/en-US/docs/Web/HTTP',
    deprecationNote: null,
  },
  {
    vendor: 'databricks',
    displayName: 'Databricks',
    // DATA category — Databricks is a data lakehouse platform, alongside
    // PostgreSQL, MySQL, MSSQL, BigQuery, and Snowflake.
    category: ConnectorCategoryENUM.DATA,
    icon: 'database-logo',
    // Single auth mode: personal access token (PAT). DATABRICKS_PAT covers
    // both classic workspaces and Unity Catalog-enabled workspaces.
    authType: ConnectorAuthTypeENUM.DATABRICKS_PAT,
    allowedAuthTypes: [ConnectorAuthTypeENUM.DATABRICKS_PAT],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.databricks.com/en/dev-tools/python-sql-connector.html',
    deprecationNote: null,
  },
  {
    vendor: 'snowflake',
    displayName: 'Snowflake',
    // DATA category — Snowflake is a data warehouse, alongside PostgreSQL,
    // MySQL, MSSQL, and BigQuery.
    category: ConnectorCategoryENUM.DATA,
    icon: 'snowflake-logo',
    // Default to keypair (recommended for service accounts); password is the
    // simpler alternative for interactive accounts. The canvas auth modal
    // presents authMode as a discriminator so both modes share one wizard flow.
    authType: ConnectorAuthTypeENUM.SNOWFLAKE_KEYPAIR,
    allowedAuthTypes: [ConnectorAuthTypeENUM.SNOWFLAKE_KEYPAIR, ConnectorAuthTypeENUM.SNOWFLAKE_PASSWORD],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.snowflake.com/en/developer-guide/node-js/nodejs-driver',
    deprecationNote: null,
  },
  {
    vendor: 'sqs',
    displayName: 'Amazon SQS',
    // AMAZON cloud-giant category — alongside S3 and SNS.
    category: ConnectorCategoryENUM.AMAZON,
    icon: 'message-square-logo',
    // Four-field shape (accessKeyId + secretAccessKey + region + queueUrl).
    // accessKeyId, region, queueUrl are non-sensitive (metadata);
    // secretAccessKey is type=password and routes to Vault.
    authType: ConnectorAuthTypeENUM.AWS_ACCESS_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.AWS_ACCESS_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/welcome.html',
    deprecationNote: null,
  },
  {
    vendor: 'kafka',
    displayName: 'Apache Kafka',
    // COMMUNICATIONS category — Kafka is an event streaming / messaging platform.
    category: ConnectorCategoryENUM.COMMUNICATIONS,
    icon: 'radio-logo',
    // Six-field shape (brokers, saslMechanism, username, password + optional ssl, caCert).
    // brokers, saslMechanism, username, ssl are non-sensitive (metadata);
    // password and caCert are type=password/pem and route to Vault.
    authType: ConnectorAuthTypeENUM.KAFKA_SASL,
    allowedAuthTypes: [ConnectorAuthTypeENUM.KAFKA_SASL],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://kafka.apache.org/documentation/',
    deprecationNote: null,
  },
  {
    vendor: 'pubsub',
    displayName: 'Google Cloud Pub/Sub',
    // Phase 7 cloud-giant categorization: Pub/Sub sits in the GOOGLE bucket
    // alongside GCS and BigQuery.
    category: ConnectorCategoryENUM.GOOGLE,
    icon: 'radio-logo',
    // Two-field service account shape (projectId + serviceAccountJson).
    // projectId is non-sensitive (metadata); serviceAccountJson routes to Vault
    // via splitCredsByClassification (type=file → VAULT_JSON).
    // Shares the GOOGLE_SERVICE_ACCOUNT auth type with GCS and BigQuery —
    // no new resolver or validate arm needed.
    authType: ConnectorAuthTypeENUM.GOOGLE_SERVICE_ACCOUNT,
    allowedAuthTypes: [ConnectorAuthTypeENUM.GOOGLE_SERVICE_ACCOUNT],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://cloud.google.com/pubsub/docs',
    deprecationNote: null,
  },
  {
    vendor: 'm365',
    displayName: 'Microsoft 365',
    // Phase 7 cloud-giant categorization: sits in the MICROSOFT bucket
    // alongside azure-blob and mssql.
    category: ConnectorCategoryENUM.MICROSOFT,
    icon: 'briefcase-business-logo',
    // OAuth2 authorization-code flow against Azure Active Directory.
    // tenantId scopes the token endpoint; clientId + clientSecret identify
    // the registered Azure AD application.
    authType: ConnectorAuthTypeENUM.MICROSOFT_OAUTH2,
    allowedAuthTypes: [ConnectorAuthTypeENUM.MICROSOFT_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://learn.microsoft.com/en-us/graph/overview',
    deprecationNote: null,
  },
  {
    vendor: 'power-bi',
    displayName: 'Microsoft Power BI',
    // Microsoft cloud-giant bucket alongside m365 and azure-blob.
    category: ConnectorCategoryENUM.MICROSOFT,
    icon: 'bar-chart-3-logo',
    // Same MICROSOFT_OAUTH2 envelope shape as m365 — the validate + resolve
    // arms in connectorInstance.service.ts are vendor-agnostic — but the
    // separate PowerBiOauthService requests tokens against the Power BI
    // audience (https://analysis.windows.net/powerbi/api/.default) and the
    // runner client hits api.powerbi.com/v1.0/myorg.
    authType: ConnectorAuthTypeENUM.MICROSOFT_OAUTH2,
    allowedAuthTypes: [ConnectorAuthTypeENUM.MICROSOFT_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://learn.microsoft.com/en-us/rest/api/power-bi/',
    deprecationNote: null,
  },
  {
    vendor: 'dynamics365',
    displayName: 'Microsoft Dynamics 365',
    // Microsoft cloud-giant bucket alongside m365 and power-bi.
    category: ConnectorCategoryENUM.MICROSOFT,
    icon: 'building-2-logo',
    // Same MICROSOFT_OAUTH2 envelope shape as m365 + power-bi, but the resolver
    // additionally carries `dataverseUrl` through from instance.metadata.
    // Dataverse tokens are environment-scoped, so dataverseUrl drives both the
    // OAuth scope (`${dataverseUrl}/.default`) and the Web API base URL
    // (`${dataverseUrl}/api/data/v9.2`). Dynamics365OauthService captures it
    // on /start and persists it to metadata on callback.
    authType: ConnectorAuthTypeENUM.MICROSOFT_OAUTH2,
    allowedAuthTypes: [ConnectorAuthTypeENUM.MICROSOFT_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://learn.microsoft.com/en-us/power-apps/developer/data-platform/webapi/overview',
    deprecationNote: null,
  },
  {
    vendor: 'airtable',
    displayName: 'Airtable',
    category: ConnectorCategoryENUM.DATA,
    icon: 'airtable-logo',
    // defaultAuthType is AIRTABLE_PAT (personal access token) for v1.
    // AIRTABLE_OAUTH2 is available as a second option via the Connect with
    // Airtable OAuth flow (PKCE-mandatory server-side handshake).
    authType: ConnectorAuthTypeENUM.AIRTABLE_PAT,
    allowedAuthTypes: [ConnectorAuthTypeENUM.AIRTABLE_PAT, ConnectorAuthTypeENUM.AIRTABLE_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://airtable.com/developers/web/api/introduction',
    deprecationNote: null,
  },
  {
    vendor: 'notion',
    displayName: 'Notion',
    category: ConnectorCategoryENUM.DATA,
    icon: 'notion-logo',
    // defaultAuthType is NOTION_INTERNAL for canvas-form-based connections.
    // NOTION_OAUTH2 is available as a second option via the OAuth popup flow
    // (NotionOauthController) — the canvas modal shows the "Connect with Notion"
    // button when the deployment has NOTION_OAUTH_CLIENT_ID/SECRET configured.
    authType: ConnectorAuthTypeENUM.NOTION_INTERNAL,
    allowedAuthTypes: [ConnectorAuthTypeENUM.NOTION_INTERNAL, ConnectorAuthTypeENUM.NOTION_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.notion.com/',
    deprecationNote: null,
  },
  {
    vendor: 'intercom',
    displayName: 'Intercom',
    category: ConnectorCategoryENUM.COMMUNICATIONS,
    icon: 'intercom-logo',
    // defaultAuthType is INTERCOM_ACCESS_TOKEN for canvas-form-based connections.
    // INTERCOM_OAUTH2 is available as a second option via the OAuth popup flow
    // (IntercomOauthController) — the canvas modal shows the "Connect with Intercom"
    // button when the deployment has INTERCOM_OAUTH_CLIENT_ID/SECRET configured.
    authType: ConnectorAuthTypeENUM.INTERCOM_ACCESS_TOKEN,
    allowedAuthTypes: [ConnectorAuthTypeENUM.INTERCOM_ACCESS_TOKEN, ConnectorAuthTypeENUM.INTERCOM_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.intercom.com/docs/build-an-integration/learn-more/rest-apis/',
    deprecationNote: null,
  },
  {
    vendor: 'shopify',
    displayName: 'Shopify',
    category: ConnectorCategoryENUM.ECOMMERCE,
    icon: 'shopify-logo',
    // defaultAuthType is SHOPIFY_ACCESS_TOKEN for custom-app connections.
    // SHOPIFY_OAUTH2 is available via the OAuth popup flow (ShopifyOauthController)
    // when SHOPIFY_OAUTH_CLIENT_ID/SECRET are configured.
    authType: ConnectorAuthTypeENUM.SHOPIFY_ACCESS_TOKEN,
    allowedAuthTypes: [ConnectorAuthTypeENUM.SHOPIFY_ACCESS_TOKEN, ConnectorAuthTypeENUM.SHOPIFY_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://shopify.dev/docs/api/admin-rest',
    deprecationNote: null,
  },
  {
    vendor: 'jira',
    displayName: 'Jira',
    category: ConnectorCategoryENUM.DEVTOOLS,
    icon: 'jira-logo',
    // defaultAuthType is JIRA_API_TOKEN for canvas-form-based connections.
    // JIRA_OAUTH2 is available as a second option via the OAuth popup flow
    // (JiraOauthController) — the canvas modal shows the "Connect with Jira"
    // button when the deployment has JIRA_OAUTH_CLIENT_ID/SECRET configured.
    authType: ConnectorAuthTypeENUM.JIRA_API_TOKEN,
    allowedAuthTypes: [ConnectorAuthTypeENUM.JIRA_API_TOKEN, ConnectorAuthTypeENUM.JIRA_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.atlassian.com/cloud/jira/platform/rest/v3/',
    deprecationNote: null,
  },
  {
    vendor: 'linear',
    displayName: 'Linear',
    category: ConnectorCategoryENUM.DEVTOOLS,
    icon: 'linear-logo',
    // defaultAuthType is LINEAR_API_KEY for canvas-form-based connections.
    // LINEAR_OAUTH2 is available as a second option via the OAuth popup flow
    // (LinearOauthController) — the canvas modal shows the "Connect with Linear"
    // button when the deployment has LINEAR_OAUTH_CLIENT_ID/SECRET configured.
    authType: ConnectorAuthTypeENUM.LINEAR_API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.LINEAR_API_KEY, ConnectorAuthTypeENUM.LINEAR_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.linear.app/',
    deprecationNote: null,
  },
  {
    vendor: 'redis-streams',
    displayName: 'Redis Streams',
    category: ConnectorCategoryENUM.COMMUNICATIONS,
    icon: 'database-logo',
    authType: ConnectorAuthTypeENUM.REDIS_CONNECTION,
    allowedAuthTypes: [ConnectorAuthTypeENUM.REDIS_CONNECTION],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://redis.io/docs/latest/develop/data-types/streams/',
    deprecationNote: null,
  },
  {
    vendor: 'rabbitmq',
    displayName: 'RabbitMQ',
    category: ConnectorCategoryENUM.COMMUNICATIONS,
    icon: 'radio-logo',
    authType: ConnectorAuthTypeENUM.RABBITMQ_USERPASS,
    allowedAuthTypes: [ConnectorAuthTypeENUM.RABBITMQ_USERPASS],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://www.rabbitmq.com/documentation.html',
    deprecationNote: null,
  },
  {
    vendor: 'mistral',
    displayName: 'Mistral AI',
    category: ConnectorCategoryENUM.LLM,
    icon: 'brain-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.mistral.ai/',
    deprecationNote: null,
  },
  {
    vendor: 'perplexity',
    displayName: 'Perplexity',
    category: ConnectorCategoryENUM.LLM,
    icon: 'brain-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.perplexity.ai/',
    deprecationNote: null,
  },
  {
    vendor: 'groq',
    displayName: 'Groq',
    category: ConnectorCategoryENUM.LLM,
    icon: 'brain-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://console.groq.com/docs',
    deprecationNote: null,
  },
  {
    vendor: 'openrouter',
    displayName: 'OpenRouter',
    category: ConnectorCategoryENUM.LLM,
    icon: 'brain-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://openrouter.ai/docs',
    deprecationNote: null,
  },
  {
    vendor: 'gemini',
    displayName: 'Google Gemini',
    category: ConnectorCategoryENUM.LLM,
    icon: 'brain-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://ai.google.dev/docs',
    deprecationNote: null,
  },
  {
    vendor: 'azure-openai',
    displayName: 'Azure OpenAI',
    category: ConnectorCategoryENUM.LLM,
    icon: 'brain-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://learn.microsoft.com/en-us/azure/ai-services/openai/',
    deprecationNote: null,
  },
  {
    vendor: 'aws-bedrock',
    displayName: 'AWS Bedrock',
    category: ConnectorCategoryENUM.AMAZON,
    icon: 'brain-logo',
    authType: ConnectorAuthTypeENUM.AWS_ACCESS_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.AWS_ACCESS_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.aws.amazon.com/bedrock/',
    deprecationNote: null,
  },
  {
    vendor: 'vertex-ai',
    displayName: 'Google Vertex AI',
    // GOOGLE cloud-giant category — Vertex sits alongside GCS / BigQuery /
    // Pub/Sub. Distinguishes from the API-key `gemini` (LLM category) vendor:
    // vertex-ai is region-scoped service-account auth for enterprise Google
    // Cloud deployments and supports Model Garden partner models too.
    category: ConnectorCategoryENUM.GOOGLE,
    icon: 'brain-logo',
    // Three-field service-account credential (projectId + serviceAccountJson +
    // location). projectId and location live in ConnectorInstance.metadata;
    // serviceAccountJson (type: 'file') routes to Vault via
    // splitCredsByClassification. Shares the GOOGLE_SERVICE_ACCOUNT auth type
    // with GCS / BigQuery / Pub/Sub — the resolved envelope now carries an
    // optional `location` field that vertex-ai requires at use-time.
    authType: ConnectorAuthTypeENUM.GOOGLE_SERVICE_ACCOUNT,
    allowedAuthTypes: [ConnectorAuthTypeENUM.GOOGLE_SERVICE_ACCOUNT],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://cloud.google.com/vertex-ai/docs',
    deprecationNote: null,
  },
  {
    vendor: 'pinecone',
    displayName: 'Pinecone',
    category: ConnectorCategoryENUM.DATA,
    icon: 'database-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.pinecone.io/',
    deprecationNote: null,
  },
  {
    vendor: 'qdrant',
    displayName: 'Qdrant',
    category: ConnectorCategoryENUM.DATA,
    icon: 'database-logo',
    // baseUrl (tenant cluster URL) SSRF: guarded at egress
    // (credentialSsrfGuard.service.ts case 'qdrant') + the runner client
    // factory's assertPublicUrl.
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://qdrant.tech/documentation/',
    deprecationNote: null,
  },
  {
    vendor: 'weaviate',
    displayName: 'Weaviate',
    category: ConnectorCategoryENUM.DATA,
    icon: 'database-logo',
    // baseUrl (tenant cluster URL) SSRF: guarded at egress
    // (credentialSsrfGuard.service.ts case 'weaviate') + the runner client
    // factory's assertPublicUrl.
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.weaviate.io/',
    deprecationNote: null,
  },
  {
    vendor: 'mailchimp',
    displayName: 'Mailchimp',
    category: ConnectorCategoryENUM.COMMUNICATIONS,
    icon: 'mail',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://mailchimp.com/developer/',
    deprecationNote: null,
  },
  {
    vendor: 'klaviyo',
    displayName: 'Klaviyo',
    category: ConnectorCategoryENUM.COMMUNICATIONS,
    icon: 'mail',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.klaviyo.com/',
    deprecationNote: null,
  },
  {
    vendor: 'mailgun',
    displayName: 'Mailgun',
    category: ConnectorCategoryENUM.COMMUNICATIONS,
    icon: 'mail',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://documentation.mailgun.com/',
    deprecationNote: null,
  },
  {
    vendor: 'freshdesk',
    displayName: 'Freshdesk',
    category: ConnectorCategoryENUM.SUPPORT,
    icon: 'headphones-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.freshdesk.com/',
    deprecationNote: null,
  },
  {
    vendor: 'bamboohr',
    displayName: 'BambooHR',
    category: ConnectorCategoryENUM.HRIS,
    icon: 'users-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://documentation.bamboohr.com/reference/get-employee',
    deprecationNote: null,
  },
  {
    vendor: 'activecampaign',
    displayName: 'ActiveCampaign',
    category: ConnectorCategoryENUM.COMMUNICATIONS,
    icon: 'mail',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.activecampaign.com/',
    deprecationNote: null,
  },
  {
    vendor: 'datadog',
    displayName: 'Datadog',
    category: ConnectorCategoryENUM.DEVTOOLS,
    icon: 'activity-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.datadoghq.com/api/',
    deprecationNote: null,
  },
  {
    vendor: 'okta',
    displayName: 'Okta',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'shield-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.okta.com/docs/reference/',
    deprecationNote: null,
  },
  {
    vendor: 'mongodb',
    displayName: 'MongoDB',
    category: ConnectorCategoryENUM.DATA,
    icon: 'database-logo',
    authType: ConnectorAuthTypeENUM.MONGODB_CONNECTION_STRING,
    allowedAuthTypes: [ConnectorAuthTypeENUM.MONGODB_CONNECTION_STRING],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://www.mongodb.com/docs/',
    deprecationNote: null,
  },
  {
    vendor: 'dropbox',
    displayName: 'Dropbox',
    category: ConnectorCategoryENUM.STORAGE,
    icon: 'cloud-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://www.dropbox.com/developers/documentation',
    deprecationNote: null,
  },
  {
    vendor: 'asana',
    displayName: 'Asana',
    category: ConnectorCategoryENUM.PROJECT_MANAGEMENT,
    icon: 'clipboard-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.asana.com/docs',
    deprecationNote: null,
  },
  {
    vendor: 'confluence',
    displayName: 'Confluence',
    category: ConnectorCategoryENUM.DEVTOOLS,
    icon: 'FileText',
    authType: ConnectorAuthTypeENUM.JIRA_API_TOKEN,
    allowedAuthTypes: [ConnectorAuthTypeENUM.JIRA_API_TOKEN],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.atlassian.com/cloud/confluence/rest/v2/',
    deprecationNote: null,
  },
  {
    vendor: 'aws-lambda',
    displayName: 'AWS Lambda',
    category: ConnectorCategoryENUM.AMAZON,
    icon: 'Zap',
    authType: ConnectorAuthTypeENUM.AWS_ACCESS_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.AWS_ACCESS_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.aws.amazon.com/lambda/',
    deprecationNote: null,
  },
  {
    vendor: 'surveymonkey',
    displayName: 'SurveyMonkey',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'clipboard-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.surveymonkey.com/api/v3/',
    deprecationNote: null,
  },
  {
    vendor: 'box',
    displayName: 'Box',
    category: ConnectorCategoryENUM.STORAGE,
    icon: 'cloud-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.box.com/reference/',
    deprecationNote: null,
  },
  {
    vendor: 'servicenow',
    displayName: 'ServiceNow',
    category: ConnectorCategoryENUM.SUPPORT,
    icon: 'headphones-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.servicenow.com/dev.do',
    deprecationNote: null,
  },
  {
    vendor: 'trello',
    displayName: 'Trello',
    category: ConnectorCategoryENUM.PROJECT_MANAGEMENT,
    icon: 'trello-logo',
    // API Key + Token auth — both passed as query params. The single-field
    // API_KEY shape does not cover a two-field key+token pair; the resolver
    // reads both from the stored creds envelope. No OAuth v1 flow required for
    // server-side integrations using a pre-generated token.
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.atlassian.com/cloud/trello/rest/',
    deprecationNote: null,
  },
  {
    vendor: 'docusign',
    displayName: 'DocuSign',
    category: ConnectorCategoryENUM.FINANCE,
    icon: 'file-signature-logo',
    // API_KEY: a pasted access token, which ends after some hours, + accountId + baseUrl.
    // DOCUSIGN_OAUTH2: through DocuSign's sign-in page (DocusignOauthController), where the
    // deployment has an app at DocuSign; svc renews the token.
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY, ConnectorAuthTypeENUM.DOCUSIGN_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.docusign.com/docs/',
    deprecationNote: null,
  },
  {
    vendor: 'smartsheet',
    displayName: 'Smartsheet',
    category: ConnectorCategoryENUM.PROJECT_MANAGEMENT,
    icon: 'table-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://smartsheet.redoc.ly/',
    deprecationNote: null,
  },
  {
    vendor: 'iterable',
    displayName: 'Iterable',
    category: ConnectorCategoryENUM.COMMUNICATIONS,
    icon: 'mail',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://api.iterable.com/api/docs',
    deprecationNote: null,
  },
  {
    vendor: 'salesloft',
    displayName: 'SalesLoft',
    category: ConnectorCategoryENUM.CRM_SALES,
    icon: 'users-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.salesloft.com/docs/api/',
    deprecationNote: null,
  },
  {
    vendor: 'zuora',
    displayName: 'Zuora',
    category: ConnectorCategoryENUM.FINANCE,
    icon: 'credit-card-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://www.zuora.com/developer/api-references/',
    deprecationNote: null,
  },
  {
    vendor: 'zoho-desk',
    displayName: 'Zoho Desk',
    category: ConnectorCategoryENUM.SUPPORT,
    icon: 'headphones-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://desk.zoho.com/DeskAPIDocument',
    deprecationNote: null,
  },
  {
    vendor: 'chargebee',
    displayName: 'Chargebee',
    category: ConnectorCategoryENUM.FINANCE,
    icon: 'credit-card-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://apidocs.chargebee.com/docs/api',
    deprecationNote: null,
  },
  {
    vendor: 'facebook',
    displayName: 'Facebook',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'share-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.facebook.com/docs/graph-api/',
    deprecationNote: null,
  },
  {
    vendor: 'instagram',
    displayName: 'Instagram',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'instagram-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/',
    deprecationNote: null,
  },
  {
    vendor: 'harvest',
    displayName: 'Harvest',
    category: ConnectorCategoryENUM.HRIS,
    icon: 'clock-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://help.getharvest.com/api-v2/',
    deprecationNote: null,
  },
  {
    vendor: 'pagerduty',
    displayName: 'PagerDuty',
    category: ConnectorCategoryENUM.DEVTOOLS,
    icon: 'alert-triangle-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.pagerduty.com/docs/',
    deprecationNote: null,
  },
  {
    vendor: 'clickup',
    displayName: 'ClickUp',
    category: ConnectorCategoryENUM.PROJECT_MANAGEMENT,
    icon: 'check-square-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://clickup.com/api/',
    deprecationNote: null,
  },
  {
    vendor: 'eventbrite',
    displayName: 'Eventbrite',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'calendar-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://www.eventbrite.com/platform/api',
    deprecationNote: null,
  },
  {
    vendor: 'wrike',
    displayName: 'Wrike',
    category: ConnectorCategoryENUM.PROJECT_MANAGEMENT,
    icon: 'layers-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.wrike.com/',
    deprecationNote: null,
  },
  {
    vendor: 'typeform',
    displayName: 'Typeform',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'file-text-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://www.typeform.com/developers/',
    deprecationNote: null,
  },
  {
    vendor: 'mixpanel',
    displayName: 'Mixpanel',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'bar-chart-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.mixpanel.com/',
    deprecationNote: null,
  },
  {
    vendor: 'clearbit',
    displayName: 'Clearbit',
    category: ConnectorCategoryENUM.CRM_SALES,
    icon: 'search-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://dashboard.clearbit.com/docs',
    deprecationNote: null,
  },
  {
    vendor: 'drift',
    displayName: 'Drift',
    category: ConnectorCategoryENUM.COMMUNICATIONS,
    icon: 'message-square-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://devdocs.drift.com/',
    deprecationNote: null,
  },
  {
    vendor: 'bigcommerce',
    displayName: 'BigCommerce',
    category: ConnectorCategoryENUM.ECOMMERCE,
    icon: 'shopping-cart-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.bigcommerce.com/docs/rest-catalog',
    deprecationNote: null,
  },
  {
    vendor: 'amplitude',
    displayName: 'Amplitude',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'bar-chart-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://www.docs.developers.amplitude.com/',
    deprecationNote: null,
  },
  {
    vendor: 'segment',
    displayName: 'Segment',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'git-branch-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://segment.com/docs/',
    deprecationNote: null,
  },
  {
    vendor: 'freshservice',
    displayName: 'Freshservice',
    category: ConnectorCategoryENUM.SUPPORT,
    icon: 'headphones-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://api.freshservice.com/',
    deprecationNote: null,
  },
  {
    vendor: 'auth0',
    displayName: 'Auth0',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'shield-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://auth0.com/docs/api/management/v2',
    deprecationNote: null,
  },
  {
    vendor: 'newrelic',
    displayName: 'New Relic',
    category: ConnectorCategoryENUM.DEVTOOLS,
    icon: 'activity-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.newrelic.com/docs/apis/',
    deprecationNote: null,
  },
  {
    vendor: 'greenhouse',
    displayName: 'Greenhouse',
    category: ConnectorCategoryENUM.HRIS,
    icon: 'users-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.greenhouse.io/harvest.html',
    deprecationNote: null,
  },
  {
    vendor: 'bitbucket',
    displayName: 'Bitbucket',
    category: ConnectorCategoryENUM.DEVTOOLS,
    icon: 'git-branch-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.atlassian.com/cloud/bitbucket/rest/',
    deprecationNote: null,
  },
  {
    vendor: 'gitlab',
    displayName: 'GitLab',
    category: ConnectorCategoryENUM.DEVTOOLS,
    icon: 'git-merge-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.gitlab.com/ee/api/rest/',
    deprecationNote: null,
  },
  {
    vendor: 'zoho-crm',
    displayName: 'Zoho CRM',
    category: ConnectorCategoryENUM.CRM_SALES,
    icon: 'users-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://www.zoho.com/crm/developer/docs/api/v2/',
    deprecationNote: null,
  },
  {
    vendor: 'woocommerce',
    displayName: 'WooCommerce',
    category: ConnectorCategoryENUM.ECOMMERCE,
    icon: 'shopping-cart-logo',
    authType: ConnectorAuthTypeENUM.WOOCOMMERCE_API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.WOOCOMMERCE_API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://woocommerce.github.io/woocommerce-rest-api-docs/',
    deprecationNote: null,
  },
  {
    vendor: 'outreach',
    displayName: 'Outreach',
    category: ConnectorCategoryENUM.CRM_SALES,
    icon: 'send-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://api.outreach.io/api/v2/docs',
    deprecationNote: null,
  },
  {
    vendor: 'pandadoc',
    displayName: 'PandaDoc',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'file-text-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.pandadoc.com/',
    deprecationNote: null,
  },
  {
    vendor: 'recurly',
    displayName: 'Recurly',
    category: ConnectorCategoryENUM.FINANCE,
    icon: 'credit-card-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.recurly.com/',
    deprecationNote: null,
  },
  {
    vendor: 'campaign-monitor',
    displayName: 'Campaign Monitor',
    category: ConnectorCategoryENUM.COMMUNICATIONS,
    icon: 'mail',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://www.campaignmonitor.com/api/v3.3/',
    deprecationNote: null,
  },
  {
    vendor: 'helpscout',
    displayName: 'Help Scout',
    category: ConnectorCategoryENUM.SUPPORT,
    icon: 'headphones-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.helpscout.com/mailbox-api/',
    deprecationNote: null,
  },
  {
    vendor: 'toggl',
    displayName: 'Toggl',
    category: ConnectorCategoryENUM.HRIS,
    icon: 'clock-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://engineering.toggl.com/docs/',
    deprecationNote: null,
  },
  {
    vendor: 'pendo',
    displayName: 'Pendo',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'bar-chart-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://engageapi.pendo.io/',
    deprecationNote: null,
  },
  {
    vendor: 'algolia',
    displayName: 'Algolia',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'search-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://www.algolia.com/doc/rest-api/search/',
    deprecationNote: null,
  },
  {
    vendor: 'launchdarkly',
    displayName: 'LaunchDarkly',
    category: ConnectorCategoryENUM.DEVTOOLS,
    icon: 'flag-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://apidocs.launchdarkly.com/',
    deprecationNote: null,
  },
  {
    vendor: 'hunter',
    displayName: 'Hunter',
    category: ConnectorCategoryENUM.CRM_SALES,
    icon: 'mail',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://hunter.io/api-documentation/v2',
    deprecationNote: null,
  },
  {
    vendor: 'copper',
    displayName: 'Copper',
    category: ConnectorCategoryENUM.CRM_SALES,
    icon: 'users-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.copper.com/',
    deprecationNote: null,
  },
  {
    vendor: 'constantcontact',
    displayName: 'Constant Contact',
    category: ConnectorCategoryENUM.COMMUNICATIONS,
    icon: 'mail',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.constantcontact.com/',
    deprecationNote: null,
  },
  {
    vendor: 'formstack',
    displayName: 'Formstack',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'file-text-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.formstack.com/',
    deprecationNote: null,
  },
  {
    vendor: 'jumpcloud',
    displayName: 'JumpCloud',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'shield-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.jumpcloud.com/api/',
    deprecationNote: null,
  },
  {
    vendor: 'lever',
    displayName: 'Lever',
    category: ConnectorCategoryENUM.HRIS,
    icon: 'users-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://hire.lever.co/developer/documentation',
    deprecationNote: null,
  },
  {
    vendor: 'workable',
    displayName: 'Workable',
    category: ConnectorCategoryENUM.HRIS,
    icon: 'users-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://workable.readme.io/',
    deprecationNote: null,
  },
  {
    vendor: 'smartrecruiters',
    displayName: 'SmartRecruiters',
    category: ConnectorCategoryENUM.HRIS,
    icon: 'users-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.smartrecruiters.com/',
    deprecationNote: null,
  },
  {
    vendor: 'chartmogul',
    displayName: 'ChartMogul',
    category: ConnectorCategoryENUM.DATA,
    icon: 'bar-chart-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://dev.chartmogul.com/',
    deprecationNote: null,
  },
  {
    vendor: 'coda',
    displayName: 'Coda',
    category: ConnectorCategoryENUM.PROJECT_MANAGEMENT,
    icon: 'file-text-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://coda.io/developers/apis/v1',
    deprecationNote: null,
  },
  {
    vendor: 'telegram',
    displayName: 'Telegram',
    category: ConnectorCategoryENUM.COMMUNICATIONS,
    icon: 'send-logo',
    authType: ConnectorAuthTypeENUM.BOT_TOKEN,
    allowedAuthTypes: [ConnectorAuthTypeENUM.BOT_TOKEN],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://core.telegram.org/bots/api',
    deprecationNote: null,
  },
  {
    vendor: 'aircall',
    displayName: 'Aircall',
    category: ConnectorCategoryENUM.COMMUNICATIONS,
    icon: 'phone-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.aircall.io/',
    deprecationNote: null,
  },
  {
    vendor: 'serpapi',
    displayName: 'SerpAPI',
    category: ConnectorCategoryENUM.DATA,
    icon: 'search-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://serpapi.com/search-api',
    deprecationNote: null,
  },
  {
    vendor: 'quickbase',
    displayName: 'Quickbase',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'database-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.quickbase.com/',
    deprecationNote: null,
  },
  {
    vendor: 'unbounce',
    displayName: 'Unbounce',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'layout-logo',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.unbounce.com/',
    deprecationNote: null,
  },
  {
    vendor: 'jobvite',
    displayName: 'Jobvite',
    category: ConnectorCategoryENUM.HRIS,
    icon: 'users',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://jobvite.com/api/documentation/',
    deprecationNote: null,
  },
  {
    vendor: 'qualtrics',
    displayName: 'Qualtrics',
    category: ConnectorCategoryENUM.DATA,
    icon: 'clipboard-list',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://api.qualtrics.com/',
    deprecationNote: null,
  },
  {
    vendor: 'wufoo',
    displayName: 'Wufoo',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'file-text',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://wufoo.github.io/docs/',
    deprecationNote: null,
  },
  {
    vendor: 'zerobounce',
    displayName: 'ZeroBounce',
    category: ConnectorCategoryENUM.DATA,
    icon: 'mail-check',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://www.zerobounce.net/docs/',
    deprecationNote: null,
  },
  {
    vendor: 'shipstation',
    displayName: 'ShipStation',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'truck',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://www.shipstation.com/docs/api/',
    deprecationNote: null,
  },
  {
    vendor: 'maxio',
    displayName: 'Maxio',
    category: ConnectorCategoryENUM.FINANCE,
    icon: 'credit-card',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.maxio.com/',
    deprecationNote: null,
  },
  {
    vendor: 'docparser',
    displayName: 'Docparser',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'file-search',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://dev.docparser.com/',
    deprecationNote: null,
  },
  {
    vendor: 'canvas',
    displayName: 'Canvas LMS',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'graduation-cap',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://canvas.instructure.com/doc/api/',
    deprecationNote: null,
  },
  {
    vendor: 'magento',
    displayName: 'Magento',
    category: ConnectorCategoryENUM.ECOMMERCE,
    icon: 'shopping-bag',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.adobe.com/commerce/webapi/rest/',
    deprecationNote: null,
  },
  {
    vendor: 'ironclad',
    displayName: 'Ironclad',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'file-key',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.ironcladapp.com/',
    deprecationNote: null,
  },
  {
    vendor: 'treasuredata',
    displayName: 'Treasure Data',
    category: ConnectorCategoryENUM.DATA,
    icon: 'database',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://api-docs.treasuredata.com/',
    deprecationNote: null,
  },
  {
    vendor: 'zoho-books',
    displayName: 'Zoho Books',
    category: ConnectorCategoryENUM.FINANCE,
    icon: 'book-open',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://www.zoho.com/books/api/v3/',
    deprecationNote: null,
  },
  {
    vendor: 'orderful',
    displayName: 'Orderful',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'arrow-left-right',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.orderful.com/',
    deprecationNote: null,
  },
  {
    vendor: 'connectwise',
    displayName: 'ConnectWise',
    category: ConnectorCategoryENUM.SUPPORT,
    icon: 'headphones',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.connectwise.com/',
    deprecationNote: null,
  },
  {
    vendor: 'elasticsearch',
    displayName: 'Elasticsearch',
    category: ConnectorCategoryENUM.DEVTOOLS,
    icon: 'search',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://www.elastic.co/guide/en/elasticsearch/reference/current/rest-apis.html',
    deprecationNote: null,
  },
  {
    vendor: 'splunk',
    displayName: 'Splunk',
    category: ConnectorCategoryENUM.DEVTOOLS,
    icon: 'search',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.splunk.com/Documentation/Splunk/latest/RESTREF/RESTprolog',
    deprecationNote: null,
  },
  {
    vendor: 'shopware',
    displayName: 'Shopware',
    category: ConnectorCategoryENUM.ECOMMERCE,
    icon: 'shopping-cart',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://shopware.stoplight.io/docs/admin-api/',
    deprecationNote: null,
  },
  {
    vendor: 'monday',
    displayName: 'Monday.com',
    category: ConnectorCategoryENUM.PROJECT_MANAGEMENT,
    icon: 'layout',
    // defaultAuthType stays API_KEY for canvas-form-based connections (a
    // personal API token). MONDAY_OAUTH2 is the second option via the OAuth
    // popup (MondayOauthController) — REQUIRED for monday_webhook_trigger,
    // because monday only JWT-signs deliveries for app/OAuth-created webhooks.
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY, ConnectorAuthTypeENUM.MONDAY_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.monday.com/api-reference/reference',
    deprecationNote: null,
  },
  {
    vendor: 'youtube',
    displayName: 'YouTube',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'play-circle',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.google.com/youtube/v3/docs',
    deprecationNote: null,
  },
  {
    vendor: 'webflow',
    displayName: 'Webflow',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'globe',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.webflow.com/data/reference',
    deprecationNote: null,
  },
  {
    vendor: 'contentful',
    displayName: 'Contentful',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'file-text',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://www.contentful.com/developers/docs/references/content-delivery-api/',
    deprecationNote: null,
  },
  {
    vendor: 'todoist',
    displayName: 'Todoist',
    category: ConnectorCategoryENUM.PROJECT_MANAGEMENT,
    icon: 'check-square',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.todoist.com/rest/v2/',
    deprecationNote: null,
  },
  {
    vendor: 'sentry',
    displayName: 'Sentry',
    category: ConnectorCategoryENUM.DEVTOOLS,
    icon: 'alert-triangle',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.sentry.io/api/',
    deprecationNote: null,
  },
  {
    vendor: 'front',
    displayName: 'Front',
    category: ConnectorCategoryENUM.COMMUNICATIONS,
    icon: 'message-square',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://dev.frontapp.com/reference/introduction',
    deprecationNote: null,
  },
  {
    vendor: 'digitalocean',
    displayName: 'DigitalOcean',
    category: ConnectorCategoryENUM.DEVTOOLS,
    icon: 'cloud',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.digitalocean.com/reference/api/',
    deprecationNote: null,
  },
  {
    vendor: 'cloudflare',
    displayName: 'Cloudflare',
    category: ConnectorCategoryENUM.DEVTOOLS,
    icon: 'shield',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.cloudflare.com/api/',
    deprecationNote: null,
  },
  {
    vendor: 'postmark',
    displayName: 'Postmark',
    category: ConnectorCategoryENUM.COMMUNICATIONS,
    icon: 'mail',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://postmarkapp.com/developer',
    deprecationNote: null,
  },
  {
    vendor: 'vercel',
    displayName: 'Vercel',
    category: ConnectorCategoryENUM.DEVTOOLS,
    icon: 'triangle',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://vercel.com/docs/rest-api',
    deprecationNote: null,
  },
  {
    vendor: 'circleci',
    displayName: 'CircleCI',
    category: ConnectorCategoryENUM.DEVTOOLS,
    icon: 'git-branch',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://circleci.com/docs/api/v2/',
    deprecationNote: null,
  },
  {
    vendor: 'render',
    displayName: 'Render',
    category: ConnectorCategoryENUM.DEVTOOLS,
    icon: 'server',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://api-docs.render.com/reference/introduction',
    deprecationNote: null,
  },
  {
    vendor: 'bitly',
    displayName: 'Bitly',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'link',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://dev.bitly.com/api-reference/',
    deprecationNote: null,
  },
  {
    vendor: 'tableau',
    displayName: 'Tableau',
    category: ConnectorCategoryENUM.DEVTOOLS,
    icon: 'bar-chart',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://help.tableau.com/current/api/rest_api/en-us/REST/rest_api.htm',
    deprecationNote: null,
  },
  {
    vendor: 'braintree',
    displayName: 'Braintree',
    category: ConnectorCategoryENUM.FINANCE,
    icon: 'credit-card',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.paypal.com/braintree/docs',
    deprecationNote: null,
  },
  {
    vendor: 'ortto',
    displayName: 'Ortto',
    category: ConnectorCategoryENUM.COMMUNICATIONS,
    icon: 'mail',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://help.ortto.com/developer/api/',
    deprecationNote: null,
  },
  {
    vendor: 'qualaroo',
    displayName: 'Qualaroo',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'clipboard-list',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://help.qualaroo.com/hc/en-us/sections/201520486-API',
    deprecationNote: null,
  },
  {
    vendor: 'yotpo',
    displayName: 'Yotpo',
    category: ConnectorCategoryENUM.ECOMMERCE,
    icon: 'star',
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://apidocs.yotpo.com/',
    deprecationNote: null,
  },
  {
    vendor: 'aws-dynamodb',
    displayName: 'AWS DynamoDB',
    category: ConnectorCategoryENUM.AMAZON,
    icon: 'Database',
    authType: ConnectorAuthTypeENUM.AWS_ACCESS_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.AWS_ACCESS_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.aws.amazon.com/dynamodb/',
    deprecationNote: null,
  },
  {
    vendor: 'aws-kinesis',
    displayName: 'AWS Kinesis',
    category: ConnectorCategoryENUM.AMAZON,
    icon: 'Activity',
    authType: ConnectorAuthTypeENUM.AWS_ACCESS_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.AWS_ACCESS_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.aws.amazon.com/kinesis/',
    deprecationNote: null,
  },
  {
    vendor: 'aws-comprehend',
    displayName: 'AWS Comprehend',
    category: ConnectorCategoryENUM.AMAZON,
    icon: 'Brain',
    authType: ConnectorAuthTypeENUM.AWS_ACCESS_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.AWS_ACCESS_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.aws.amazon.com/comprehend/',
    deprecationNote: null,
  },
  {
    vendor: 'xero',
    displayName: 'Xero',
    // FINANCE category — Xero is a cloud accounting platform alongside Stripe,
    // DocuSign, Zuora, Chargebee, and Zoho Books.
    category: ConnectorCategoryENUM.FINANCE,
    icon: 'Calculator',
    // Single auth mode: OAuth2 authorization-code flow against Xero identity server.
    // tenantId (Xero organisation UUID) is stored on instance.metadata after the
    // /connections endpoint resolves it post-token-exchange.
    authType: ConnectorAuthTypeENUM.XERO_OAUTH2,
    allowedAuthTypes: [ConnectorAuthTypeENUM.XERO_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.xero.com/documentation/api/accounting/overview',
    deprecationNote: null,
  },
  {
    vendor: 'quickbooks',
    displayName: 'QuickBooks Online',
    // FINANCE category — QuickBooks Online is the dominant SMB cloud accounting platform.
    // Sits alongside Stripe, Zuora, Chargebee, and Zoho Books in the finance bucket.
    category: ConnectorCategoryENUM.FINANCE,
    icon: 'Calculator',
    // Single auth mode: OAuth2 authorization-code flow against Intuit identity server
    // (appcenter.intuit.com). realmId (Intuit company ID) is returned as a query param
    // in the OAuth callback and stored on instance.metadata; accessToken + refreshToken
    // live in Vault. Token exchange uses HTTP Basic auth (NOT body params).
    authType: ConnectorAuthTypeENUM.QUICKBOOKS_OAUTH2,
    allowedAuthTypes: [ConnectorAuthTypeENUM.QUICKBOOKS_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.intuit.com/app/developer/qbo/docs/api/accounting/all-entities/account',
    deprecationNote: null,
  },
  {
    vendor: 'zoom',
    displayName: 'Zoom',
    // COMMUNICATIONS category — Zoom is a video conferencing / communication platform
    // alongside Slack, Discord, Twilio.
    category: ConnectorCategoryENUM.COMMUNICATIONS,
    icon: 'Video',
    // Single auth mode: OAuth2 authorization-code flow against Zoom identity server.
    // userId (Zoom user UUID, ~22 chars) and accountId are stored on instance.metadata
    // after GET /v2/users/me resolves them post-token-exchange; accessToken + refreshToken
    // live in Vault. Token exchange uses HTTP Basic auth (NOT body params).
    authType: ConnectorAuthTypeENUM.ZOOM_OAUTH2,
    allowedAuthTypes: [ConnectorAuthTypeENUM.ZOOM_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.zoom.us/docs/api/',
    deprecationNote: null,
  },
  {
    vendor: 'marketo',
    displayName: 'Marketo Engage',
    // CRM_SALES category — Marketo is primarily used for lead management, email marketing
    // automation, and CRM integration in iPaaS contexts. No MARKETING_AUTOMATION category
    // exists in ConnectorCategoryENUM; CRM_SALES is the closest fit.
    category: ConnectorCategoryENUM.CRM_SALES,
    icon: 'Megaphone',
    // Single auth mode: server-to-server OAuth2 client_credentials grant. No browser flow.
    // The user provides munchkinId + clientId + clientSecret in the credential modal.
    // munchkinId (per-customer base URL identifier, format 123-ABC-456) and clientId live
    // on instance.metadata; clientSecret is stored in Vault. Access tokens are minted JIT
    // during credential resolution — never persisted.
    authType: ConnectorAuthTypeENUM.MARKETO_OAUTH2,
    allowedAuthTypes: [ConnectorAuthTypeENUM.MARKETO_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.marketo.com/rest-api/',
    deprecationNote: null,
  },
  {
    vendor: 'linkedin',
    displayName: 'LinkedIn',
    // CRM_SALES category — LinkedIn is primarily used as a sales/marketing platform
    // in iPaaS contexts (lead enrichment, social outreach, prospecting), not as a
    // generic comms channel.
    category: ConnectorCategoryENUM.CRM_SALES,
    icon: 'Linkedin',
    // Single auth mode: OAuth2 authorization-code flow against LinkedIn identity server.
    // personId (LinkedIn member ID, stripped from urn:li:person: URN) is stored on
    // instance.metadata after the /v2/userinfo endpoint resolves it post-token-exchange.
    // Standard sign-in OAuth2 does NOT issue refresh tokens; MDP partners may receive them.
    authType: ConnectorAuthTypeENUM.LINKEDIN_OAUTH2,
    allowedAuthTypes: [ConnectorAuthTypeENUM.LINKEDIN_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api',
    deprecationNote: null,
  },
  {
    vendor: 'paypal',
    displayName: 'PayPal',
    // FINANCE category — PayPal is a leading global payment platform alongside
    // Stripe, Braintree, and Chargebee.
    // Uses pure server-to-server client_credentials OAuth2 — no browser flow.
    // environment ('sandbox'|'live') and clientId live on instance.metadata;
    // clientSecret lives in Vault. accessToken is minted JIT during resolution.
    category: ConnectorCategoryENUM.FINANCE,
    icon: 'Wallet',
    authType: ConnectorAuthTypeENUM.PAYPAL_OAUTH2,
    allowedAuthTypes: [ConnectorAuthTypeENUM.PAYPAL_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.paypal.com/docs/api/orders/v2/',
    deprecationNote: null,
  },
  {
    vendor: 'ringcentral',
    displayName: 'RingCentral',
    // COMMUNICATIONS category — RingCentral is a cloud UCaaS platform (voice, SMS, video,
    // messaging) alongside Zoom, Slack, Twilio.
    category: ConnectorCategoryENUM.COMMUNICATIONS,
    icon: 'Phone',
    // Single auth mode: OAuth2 authorization-code flow. Environment toggle (sandbox|production)
    // persisted on metadata; accountId + extensionId discovered via
    // GET /restapi/v1.0/account/~/extension/~ post-token-exchange. accessToken + refreshToken
    // live in Vault. Token exchange uses HTTP Basic auth (clientId:clientSecret).
    authType: ConnectorAuthTypeENUM.RINGCENTRAL_OAUTH2,
    allowedAuthTypes: [ConnectorAuthTypeENUM.RINGCENTRAL_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.ringcentral.com/api-reference',
    deprecationNote: null,
  },
  {
    vendor: 'pinterest',
    displayName: 'Pinterest',
    // OTHER category — no SOCIAL category exists; Pinterest is a visual discovery
    // platform (boards, pins). Authorization-code OAuth2 with HTTP Basic on token
    // exchange and continuous_refresh=true for rolling refresh tokens.
    // username (non-secret) lives on instance.metadata; accessToken + refreshToken
    // live in Vault. QUIRK: Pinterest has no stable user id — username can change.
    category: ConnectorCategoryENUM.OTHER,
    icon: 'Image',
    authType: ConnectorAuthTypeENUM.PINTEREST_OAUTH2,
    allowedAuthTypes: [ConnectorAuthTypeENUM.PINTEREST_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.pinterest.com/docs/api/v5/',
    deprecationNote: null,
  },
  {
    vendor: 'paylocity',
    displayName: 'Paylocity',
    // HRIS category — Paylocity is a leading cloud-based HR and payroll platform
    // serving SMBs and mid-market enterprises. Uses pure server-to-server
    // client_credentials OAuth2 (fixed endpoint) — no browser flow.
    // companyId and clientId live on instance.metadata; clientSecret lives in Vault.
    // accessToken is minted JIT during resolution.
    category: ConnectorCategoryENUM.HRIS,
    icon: 'Users',
    authType: ConnectorAuthTypeENUM.PAYLOCITY_OAUTH2,
    allowedAuthTypes: [ConnectorAuthTypeENUM.PAYLOCITY_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.paylocity.com/integrations/reference/',
    deprecationNote: null,
  },
  {
    vendor: 'sfmc',
    displayName: 'Salesforce Marketing Cloud',
    // CRM_SALES category — SFMC is the leading enterprise marketing automation
    // platform, tightly integrated with Salesforce CRM for lead nurturing, email
    // campaigns, journey automation, and Data Extension management.
    // Uses pure server-to-server client_credentials OAuth2 — no browser flow.
    // subdomain (TSSD) and clientId live on instance.metadata; clientSecret lives
    // in Vault. accessToken and restInstanceUrl are minted JIT during resolution.
    category: ConnectorCategoryENUM.CRM_SALES,
    icon: 'Megaphone',
    authType: ConnectorAuthTypeENUM.SFMC_OAUTH2,
    allowedAuthTypes: [ConnectorAuthTypeENUM.SFMC_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.salesforce.com/docs/marketing/marketing-cloud/guide/',
    deprecationNote: null,
  },
  {
    vendor: 'aws-redshift',
    displayName: 'Amazon Redshift',
    category: ConnectorCategoryENUM.DATA,
    icon: 'Database',
    authType: ConnectorAuthTypeENUM.AWS_ACCESS_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.AWS_ACCESS_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.aws.amazon.com/redshift/latest/mgmt/data-api.html',
    deprecationNote: null,
  },
  {
    vendor: 'cvent',
    displayName: 'Cvent',
    // OTHER category — Cvent is a leading event-management platform for planning,
    // marketing, and managing corporate events, conferences, and trade shows.
    // Uses pure server-to-server client_credentials OAuth2 (fixed endpoint) — no browser flow.
    // clientId lives on instance.metadata; clientSecret lives in Vault.
    // accessToken is minted JIT during resolution.
    category: ConnectorCategoryENUM.OTHER,
    icon: 'Calendar',
    authType: ConnectorAuthTypeENUM.CVENT_OAUTH2,
    allowedAuthTypes: [ConnectorAuthTypeENUM.CVENT_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.cvent.com/',
    deprecationNote: null,
  },
  {
    vendor: 'coupa',
    displayName: 'Coupa',
    // OTHER category — Coupa is a leading cloud-based procurement and spend management
    // platform for enterprise purchasing, invoicing, and supplier management.
    // Uses per-tenant subdomain client_credentials OAuth2 — no browser flow.
    // instanceName (subdomain) and clientId live on instance.metadata; clientSecret lives in Vault.
    // accessToken is minted JIT during resolution. instanceName drives both the token URL
    // and the API base URL (SSRF-guarded by regex).
    category: ConnectorCategoryENUM.OTHER,
    icon: 'ShoppingCart',
    authType: ConnectorAuthTypeENUM.COUPA_OAUTH2,
    allowedAuthTypes: [ConnectorAuthTypeENUM.COUPA_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://compass.coupa.com/en-us/products/product-documentation/integration-resources/integrate-with-coupa/oauth-2-0-authentication-for-the-coupa-api',
    deprecationNote: null,
  },
  {
    vendor: 'azure-cosmos-db',
    displayName: 'Azure Cosmos DB',
    // DATA category — Microsoft Azure Cosmos DB is a globally distributed,
    // multi-model NoSQL database for modern app development (formerly DocumentDB).
    // Uses account master-key auth — the @azure/cosmos SDK signs requests locally
    // with HMAC-SHA256; no OAuth flow, no JIT token mint.
    // endpoint is non-sensitive and lives on instance.metadata;
    // key (master key) is type=password and lives in Vault via SecretRef.
    // SSRF guard enforced at test-credential time: endpoint must match
    // ^https://[A-Za-z0-9][A-Za-z0-9-]{0,62}\.documents\.azure\.com(:\d{1,5})?/?$
    category: ConnectorCategoryENUM.DATA,
    icon: 'Database',
    authType: ConnectorAuthTypeENUM.AZURE_COSMOS_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.AZURE_COSMOS_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://learn.microsoft.com/en-us/azure/cosmos-db/',
    deprecationNote: null,
  },
  {
    vendor: 'domo',
    displayName: 'Domo',
    // DATA category — Domo is a cloud business intelligence and data visualization
    // platform for connecting, preparing, and visualizing data from hundreds of sources.
    // Uses pure server-to-server client_credentials OAuth2 (fixed endpoint) — no browser flow.
    // clientId lives on instance.metadata; clientSecret lives in Vault.
    // accessToken is minted JIT during resolution. Fixed host api.domo.com — no SSRF guard needed.
    category: ConnectorCategoryENUM.DATA,
    icon: 'BarChart3',
    authType: ConnectorAuthTypeENUM.DOMO_OAUTH2,
    allowedAuthTypes: [ConnectorAuthTypeENUM.DOMO_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.domo.com/portal/8ba8b31a75e44-domo-apis',
    deprecationNote: null,
  },
  {
    vendor: 'sugarcrm',
    displayName: 'SugarCRM',
    // CRM_SALES category — SugarCRM is a customer relationship management platform
    // for managing accounts, contacts, leads, opportunities, and cases.
    // Uses OAuth2 password grant (server-to-server, no browser flow). instanceUrl is
    // per-customer (SugarCloud or self-hosted) — SSRF-guarded at egress.
    // instanceUrl + username + clientId live on instance.metadata; password +
    // clientSecret live in Vault. accessToken is minted JIT during resolution.
    category: ConnectorCategoryENUM.CRM_SALES,
    icon: 'Users',
    authType: ConnectorAuthTypeENUM.SUGARCRM_OAUTH2,
    allowedAuthTypes: [ConnectorAuthTypeENUM.SUGARCRM_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://support.sugarcrm.com/Documentation/Sugar_Developer/Sugar_Developer_Guide/Integration/Web_Services/REST_API/',
    deprecationNote: null,
  },
  {
    vendor: 'zoominfo',
    displayName: 'ZoomInfo',
    // CRM_SALES category — ZoomInfo is a B2B intelligence platform for enriching
    // contact and company records with firmographic data, contact information,
    // and intent signals. Used alongside CRM systems for sales and marketing workflows.
    // Uses PKI / JWT server-to-server authentication (RS256 signed JWT, no browser flow).
    // username + clientId live on instance.metadata; privateKey lives in Vault.
    // accessToken is minted JIT during resolution. Fixed host api.zoominfo.com — no SSRF guard needed.
    category: ConnectorCategoryENUM.CRM_SALES,
    icon: 'user-search',
    authType: ConnectorAuthTypeENUM.ZOOMINFO_PKI,
    allowedAuthTypes: [ConnectorAuthTypeENUM.ZOOMINFO_PKI],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://api.zoominfo.com/docs',
    deprecationNote: null,
  },
  {
    vendor: 'anaplan',
    displayName: 'Anaplan',
    // FINANCE category — Anaplan is an FP&A / connected planning platform used
    // for financial planning, budgeting, forecasting, and supply chain planning.
    // Uses Basic-auth JIT token minting: username + password → POST
    // https://auth.anaplan.com/token/authenticate → AnaplanAuthToken.
    // username lives on instance.metadata; password lives in Vault.
    // accessToken is minted JIT during resolution.
    // Fixed hosts auth.anaplan.com + api.anaplan.com — NO SSRF guard needed.
    category: ConnectorCategoryENUM.FINANCE,
    icon: 'LineChart',
    authType: ConnectorAuthTypeENUM.ANAPLAN_BASIC,
    allowedAuthTypes: [ConnectorAuthTypeENUM.ANAPLAN_BASIC],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://anaplan.docs.apiary.io/',
    deprecationNote: null,
  },
  {
    vendor: 'adroll',
    displayName: 'AdRoll',
    // CRM_SALES category — AdRoll (NextRoll) is a leading digital advertising
    // and retargeting platform used for display, social, and email retargeting
    // campaigns. Tightly integrated with CRM and marketing automation workflows.
    // Authorization-code OAuth2 via services.adroll.com (single scope 'all').
    // Post-exchange: primary advertisable EID discovered via NextRoll API.
    // accessToken + refreshToken live in Vault; advertisableEid + clientId in metadata.
    // Every API call requires both Bearer token + ?apikey={clientId} query param.
    category: ConnectorCategoryENUM.CRM_SALES,
    icon: 'Megaphone',
    authType: ConnectorAuthTypeENUM.ADROLL_OAUTH2,
    allowedAuthTypes: [ConnectorAuthTypeENUM.ADROLL_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://apidocs.nextroll.com/',
    deprecationNote: null,
  },
  {
    vendor: 'ldap',
    displayName: 'LDAP',
    // OTHER category — matches existing identity/directory connectors (okta, auth0, jumpcloud).
    // LDAP (Lightweight Directory Access Protocol) is used for user authentication and
    // directory lookups in identity/IAM workflows. Simple bind over LDAP(S).
    // url + bindDN live on instance.metadata; bindPassword lives in Vault.
    // No JIT token mint — bindPassword reaches the runner directly.
    // SSRF guard enforced in svc at egress (resolveCredentialsEnvelope →
    // CredentialSsrfGuardService; CONNSAVE-SSRF) and runner (assertPublicHost).
    // Cloud runner targets publicly-reachable LDAPS endpoints (e.g. JumpCloud ldap.jumpcloud.com:636).
    category: ConnectorCategoryENUM.OTHER,
    icon: 'Network',
    authType: ConnectorAuthTypeENUM.LDAP_BIND,
    allowedAuthTypes: [ConnectorAuthTypeENUM.LDAP_BIND],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://ldap.com/learn-about-ldap/',
    deprecationNote: null,
  },
  {
    vendor: 'onelogin',
    displayName: 'OneLogin',
    // OTHER category — consistent with Okta, Auth0, JumpCloud (identity/IAM connectors).
    category: ConnectorCategoryENUM.OTHER,
    icon: 'UserCog',
    authType: ConnectorAuthTypeENUM.ONELOGIN_OAUTH2,
    allowedAuthTypes: [ConnectorAuthTypeENUM.ONELOGIN_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.onelogin.com/api-docs/2/getting-started/dev-overview',
    deprecationNote: null,
  },
  {
    vendor: 'gusto',
    displayName: 'Gusto',
    // HRIS category — matches BambooHR and Paylocity. Gusto is a payroll and
    // benefits platform; the shipped components read the employee roster and
    // payroll runs, and create employees.
    // Authorization-code OAuth2. Post-exchange the company UUID is discovered
    // via GET /v1/token_info (`resource.uuid`).
    // accessToken + refreshToken live in Vault; companyUuid + environment in metadata.
    // NOTE: the access token lives only 2 hours and the refresh token is
    // SINGLE-USE, so unlike the v1-deferred-refresh vendors the resolve arm
    // refreshes and persists the rotation (see gusto.credentials.ts).
    category: ConnectorCategoryENUM.HRIS,
    icon: 'Users',
    authType: ConnectorAuthTypeENUM.GUSTO_OAUTH2,
    allowedAuthTypes: [ConnectorAuthTypeENUM.GUSTO_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://docs.gusto.com/app-integrations/docs/introduction',
    deprecationNote: null,
  },
  {
    vendor: 'square',
    displayName: 'Square',
    // FINANCE category — matches the payments family (Stripe, PayPal, Braintree).
    // Authorization-code OAuth2; merchantId arrives on the token response and
    // the primary location comes from GET /v2/locations.
    // accessToken + refreshToken live in Vault; merchantId + environment +
    // locationId in metadata. 30-day access token refreshed svc-side.
    // A second SQUARE_ACCESS_TOKEN (personal access token) arm is deferred —
    // see the note on SQUARE_PASSTHROUGH in the runner connector.
    category: ConnectorCategoryENUM.FINANCE,
    icon: 'CreditCard',
    authType: ConnectorAuthTypeENUM.SQUARE_OAUTH2,
    allowedAuthTypes: [ConnectorAuthTypeENUM.SQUARE_OAUTH2],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developer.squareup.com/reference/square',
    deprecationNote: null,
  },
  {
    vendor: 'whatsapp',
    displayName: 'WhatsApp Business',
    // COMMUNICATIONS category — sits with the other messaging vendors
    // (Slack, Telegram, Twilio, RingCentral), not with Facebook/Instagram
    // under OTHER: what this connector does is send and receive messages.
    category: ConnectorCategoryENUM.COMMUNICATIONS,
    icon: 'MessageCircle',
    // Generic API_KEY, exactly like the sibling `facebook` connector: the Cloud
    // API is Graph with an `Authorization: Bearer` header. The credential is a
    // multi-field set (token + phoneNumberId + optional wabaId), which the
    // schema-driven API_KEY materialiser already carries through — no new
    // envelope arm and no new resolve arm.
    //
    // Meta's Embedded Signup OAuth flow is deliberately NOT offered: it exists
    // for Tech Providers onboarding OTHER businesses' WhatsApp accounts and
    // needs a reviewed Meta app, whereas a self-serve connector talks to the
    // operator's own account via a Business Manager System User token.
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://developers.facebook.com/docs/whatsapp/cloud-api/get-started',
    deprecationNote: null,
  },
  // MCP (Model Context Protocol) — generic HTTP + bearer-token connector for
  // connecting to any MCP server. Supports BEARER and NONE auth types.
  // The resolve arm lives in connectorInstanceInternal.service.ts.
  {
    vendor: 'mcp',
    displayName: 'MCP Server',
    category: ConnectorCategoryENUM.OTHER,
    icon: 'Server',
    authType: ConnectorAuthTypeENUM.BEARER,
    allowedAuthTypes: [ConnectorAuthTypeENUM.BEARER, ConnectorAuthTypeENUM.NONE],
    status: ConnectorStatusENUM.GA,
    docsUrl: 'https://modelcontextprotocol.io/introduction',
    deprecationNote: null,
  },
];

@Injectable()
export class ConnectorSeedService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ConnectorSeedService.name);

  constructor(
    @InjectRepository(Connector)
    private readonly connectorWrite: Repository<Connector>,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.seedCatalog();
  }

  async seedCatalog(): Promise<void> {
    // W9 / PATTERN-IDEMPOTENT: a single bulk `upsert` keyed on the unique
    // `vendor` column replaces the former per-row `findOne`-then-`save` loop.
    // This fixes three latent problems at once:
    //   (a) N+1 — one round-trip instead of one SELECT + (first boot) N INSERTs;
    //   (b) the concurrent-boot race — two svc replicas booting at the same time
    //       could both pass the `findOne` "not found" check and then collide on
    //       the `UQ_connectors_vendor` unique constraint, crashing one boot.
    //       `ON CONFLICT (vendor) DO UPDATE` is atomic, so concurrent boots are
    //       harmless;
    //   (c) drift — the old skip-if-exists path NEVER updated a connector whose
    //       catalog metadata (displayName, category, icon, status, docsUrl, …)
    //       had changed in KNOWN_CONNECTORS; the upsert now reconciles drifted
    //       rows on every boot.
    //
    // `skipUpdateIfNoValuesChanged` makes the common steady-state boot (nothing
    // changed) a true no-op: Postgres emits `... DO UPDATE SET ... WHERE
    // <col> IS DISTINCT FROM EXCLUDED.<col>`, so an unchanged row triggers no
    // write. The `@UpdateDateColumn` (`updatedDate`) on the embedded
    // StandardFields does NOT defeat this — TypeORM appends it as
    // `updatedDate = DEFAULT` OUTSIDE the IS-DISTINCT-FROM skip predicate, so it
    // only bumps when some other column actually changed.
    try {
      await this.connectorWrite.upsert(KNOWN_CONNECTORS, {
        conflictPaths: ['vendor'],
        skipUpdateIfNoValuesChanged: true,
      });
    } catch (err) {
      throw this.rethrowEnumGap(err);
    }
    this.logger.log(`ConnectorSeedService: catalog seed complete. ${KNOWN_CONNECTORS.length} vendors upserted.`);
  }

  /**
   * Turn an opaque Postgres invalid-enum-value boot crash into an actionable
   * error. When a `vendor`/`authType`/`category`/`status` enum value present in
   * KNOWN_CONNECTORS has not yet been added to the backing Postgres enum type
   * (the classic "added a TS enum value but forgot the `ALTER TYPE … ADD VALUE`
   * migration" trap — see AddAdrollOneloginAuthTypes), the upsert fails with
   * SQLSTATE 22P02 and a message like
   *   `invalid input value for enum connectors_authtype_enum: "ADROLL_OAUTH2"`.
   * Left unhandled this surfaces as an inscrutable boot failure. We re-throw a
   * message that names the offending enum type + value and tells the operator
   * exactly what to do.
   *
   * Returns the error to throw (caller does `throw this.rethrowEnumGap(err)`),
   * so non-enum errors propagate unchanged with their original stack.
   */
  private rethrowEnumGap(err: unknown): unknown {
    if (err instanceof QueryFailedError) {
      // pg surfaces SQLSTATE on driverError.code; 22P02 = invalid_text_representation,
      // which Postgres uses for invalid enum input.
      const driverError = err.driverError as { code?: string } | undefined;
      const match = /invalid input value for enum (\S+): "([^"]*)"/.exec(err.message);
      if (driverError?.code === '22P02' || match) {
        const enumType = match?.[1] ?? 'an unknown connector enum';
        const value = match?.[2] ?? 'an unknown value';
        return new Error(
          `ConnectorSeedService: cannot seed catalog — Postgres enum "${enumType}" is missing the value "${value}". ` +
            `A connector in KNOWN_CONNECTORS uses an enum value that has not been added to the database enum type. ` +
            `Add an \`ALTER TYPE ${enumType} ADD VALUE IF NOT EXISTS '${value}'\` migration (see AddAdrollOneloginAuthTypes for the pattern), then re-run migrations.`,
        );
      }
    }
    return err;
  }

  /** Exposed for testing idempotency: returns the list of expected vendors. */
  static get knownVendors(): string[] {
    return KNOWN_CONNECTORS.map((c) => c.vendor);
  }
}
