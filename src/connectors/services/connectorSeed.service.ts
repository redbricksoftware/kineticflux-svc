import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Connector } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { ConnectorAuthTypeENUM, ConnectorCategoryENUM, ConnectorStatusENUM } from '@kineticflux/shared-dto';

type SeedConnector = Omit<Connector, 'connectorId' | 'standardFields'>;

const KNOWN_CONNECTORS: SeedConnector[] = [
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
    authType: ConnectorAuthTypeENUM.SALESFORCE_USERPASS,
    allowedAuthTypes: [ConnectorAuthTypeENUM.SALESFORCE_USERPASS],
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
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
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
    // Bearer token auth — access token (OAuth or integration key JWT) + accountId
    // + baseUrl stored via the API_KEY credential shape. The resolver reads
    // all three from the stored creds envelope.
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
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
    authType: ConnectorAuthTypeENUM.API_KEY,
    allowedAuthTypes: [ConnectorAuthTypeENUM.API_KEY],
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
    for (const data of KNOWN_CONNECTORS) {
      const existing = await this.connectorWrite.findOne({ where: { vendor: data.vendor } });
      if (existing) {
        this.logger.debug(`Connector "${data.vendor}" already exists — skipping seed.`);
        continue;
      }
      await this.connectorWrite.save(this.connectorWrite.create(data));
      this.logger.log(`ConnectorSeedService: seeded connector "${data.vendor}" (${data.displayName}).`);
    }
    this.logger.log(`ConnectorSeedService: catalog seed complete. ${KNOWN_CONNECTORS.length} vendors checked.`);
  }

  /** Exposed for testing idempotency: returns the list of expected vendors. */
  static get knownVendors(): string[] {
    return KNOWN_CONNECTORS.map((c) => c.vendor);
  }
}
