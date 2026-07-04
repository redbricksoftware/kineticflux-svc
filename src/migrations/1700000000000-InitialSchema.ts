import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Squashed baseline schema for kineticflux svc.
 *
 * Replaces the 113 incremental migrations that preceded launch. Built from a
 * `pg_dump --schema-only` of a known-good dev DB at full migration HEAD (not
 * `migration:generate`, which cannot reproduce the partitioned tables,
 * partial/CHECK constraints, `uuidv7()` defaults, or partial-unique indexes).
 *
 * Partition policy: only the partitioned parents + their DEFAULT partitions
 * live here. Monthly partitions are created idempotently at runtime by
 * PartitionMaintenanceService (CREATE TABLE IF NOT EXISTS ... PARTITION OF),
 * so no calendar months are baked into the baseline.
 *
 * Catalog/seed data (connectors, RBAC permissions/roles, super-admin) is NOT
 * seeded here — the idempotent OnApplicationBootstrap seed services own it.
 *
 * Indexes use plain transactional CREATE INDEX (safe on an empty DB); the
 * CONCURRENTLY form is only needed when indexing a live populated table.
 */
export class InitialSchema1700000000000 implements MigrationInterface {
  name = 'InitialSchema1700000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA public;

CREATE TYPE public.agent_status_enum AS ENUM (
    'PENDING_REGISTRATION',
    'ACTIVE',
    'REVOKED'
);

CREATE TYPE public.alerts_kind_enum AS ENUM (
    'AUTH_EXPIRED',
    'AUTH_RECOVERED',
    'RUN_FAILED',
    'RUN_RECOVERED',
    'RATE_LIMIT_HIGH',
    'SLO_BREACH',
    'MAINTENANCE_WINDOW',
    'DLQ_DEPTH',
    'SCHEMA_MISMATCH',
    'BUDGET_THRESHOLD_WARNING',
    'BUDGET_THRESHOLD_CUTOFF'
);

CREATE TYPE public.alerts_severity_enum AS ENUM (
    'CRITICAL',
    'ERROR',
    'WARNING',
    'INFO',
    'SUCCESS'
);

CREATE TYPE public.alerts_source_enum AS ENUM (
    'SYSTEM',
    'CONNECTOR',
    'FLOW',
    'RUN',
    'USER'
);

CREATE TYPE public.assist_message_role AS ENUM (
    'USER',
    'ASSISTANT',
    'TOOL',
    'SYSTEM'
);

CREATE TYPE public.assist_org_configs_provider_enum AS ENUM (
    'ANTHROPIC',
    'OLLAMA'
);

CREATE TYPE public.assist_platform_configs_provider_enum AS ENUM (
    'ANTHROPIC',
    'OLLAMA'
);

CREATE TYPE public.connector_instances_environment_enum AS ENUM (
    'SANDBOX',
    'PRODUCTION'
);

CREATE TYPE public.connector_instances_lastteststatus_enum AS ENUM (
    'VERIFIED',
    'FAILED',
    'NOT_TESTED'
);

CREATE TYPE public.connectors_authtype_enum AS ENUM (
    'OAUTH2',
    'API_KEY',
    'BASIC',
    'MTLS_OAUTH2',
    'NONE',
    'SFTP',
    'S3_ACCESS_KEY',
    'BOT_TOKEN',
    'BEARER',
    'OAUTH2_CLIENT_CREDENTIALS',
    'AZURE_BLOB_KEY',
    'SALESFORCE_USERPASS',
    'GOOGLE_OAUTH2',
    'OLLAMA_CONNECTION',
    'TWILIO',
    'AWS_SNS',
    'DISCORD_WEBHOOK',
    'SENDGRID_API_KEY',
    'SMTP',
    'POSTGRES_USERPASS',
    'MYSQL_USERPASS',
    'MSSQL_USERPASS',
    'ZENDESK_API_TOKEN',
    'ZENDESK_OAUTH2',
    'GOOGLE_SERVICE_ACCOUNT',
    'AWS_ACCESS_KEY',
    'DATABRICKS_PAT',
    'GITHUB_APP',
    'GITHUB_PAT',
    'KAFKA_SASL',
    'MICROSOFT_OAUTH2',
    'SNOWFLAKE_KEYPAIR',
    'SNOWFLAKE_PASSWORD',
    'AIRTABLE_PAT',
    'AIRTABLE_OAUTH2',
    'NOTION_INTERNAL',
    'NOTION_OAUTH2',
    'JIRA_API_TOKEN',
    'JIRA_OAUTH2',
    'SHOPIFY_ACCESS_TOKEN',
    'SHOPIFY_OAUTH2',
    'INTERCOM_ACCESS_TOKEN',
    'INTERCOM_OAUTH2',
    'LINEAR_API_KEY',
    'LINEAR_OAUTH2',
    'REDIS_CONNECTION',
    'RABBITMQ_USERPASS',
    'PAYPAL_OAUTH2',
    'QUICKBOOKS_OAUTH2',
    'XERO_OAUTH2',
    'MARKETO_OAUTH2',
    'SFMC_OAUTH2',
    'PINTEREST_OAUTH2',
    'LINKEDIN_OAUTH2',
    'RINGCENTRAL_OAUTH2',
    'ZOOM_OAUTH2',
    'PAYLOCITY_OAUTH2',
    'COUPA_OAUTH2',
    'CVENT_OAUTH2',
    'AZURE_COSMOS_KEY'
);

CREATE TYPE public.connectors_category_enum AS ENUM (
    'COMMUNICATIONS',
    'FINANCE',
    'LLM',
    'DATA',
    'DEVTOOLS',
    'OTHER',
    'STORAGE',
    'GOOGLE',
    'MICROSOFT',
    'AMAZON',
    'HRIS',
    'CRM_SALES',
    'ECOMMERCE',
    'PROJECT_MANAGEMENT',
    'SUPPORT'
);

CREATE TYPE public.connectors_status_enum AS ENUM (
    'ALPHA',
    'BETA',
    'GA',
    'DEPRECATED'
);

CREATE TYPE public.destination_kind_enum AS ENUM (
    'S3',
    'SFTP',
    'LOCAL_FS'
);

CREATE TYPE public.flow_dependency_edges_edgekind_enum AS ENUM (
    'FLOW_USES_CONNECTOR_INSTANCE',
    'FLOW_USES_SECRET_REF'
);

CREATE TYPE public.flow_dependency_edges_sourcetype_enum AS ENUM (
    'FLOW',
    'CONNECTOR_INSTANCE',
    'SECRET_REF'
);

CREATE TYPE public.flow_dependency_edges_targettype_enum AS ENUM (
    'FLOW',
    'CONNECTOR_INSTANCE',
    'SECRET_REF'
);

CREATE TYPE public.flow_run_vertex_results_status_enum AS ENUM (
    'PENDING',
    'BUILDING',
    'BUILT',
    'CACHED',
    'FAILED',
    'FAILED_HANDLED',
    'SKIPPED',
    'TIMED_OUT',
    'CANCELLED'
);

CREATE TYPE public.flow_runs_kind_enum AS ENUM (
    'FULL',
    'PARTIAL'
);

CREATE TYPE public.flow_runs_prioritytier_enum AS ENUM (
    'HIGH',
    'DEFAULT',
    'LOW'
);

CREATE TYPE public.flow_runs_status_enum AS ENUM (
    'QUEUED',
    'RUNNING',
    'SUCCEEDED',
    'FAILED',
    'TIMED_OUT',
    'CANCELLED'
);

CREATE TYPE public.flow_runs_triggeredby_enum AS ENUM (
    'API',
    'MANUAL_UI',
    'MANUAL_RERUN',
    'WEBHOOK',
    'SCHEDULE',
    'MCP',
    'TEMPLATE_TEST',
    'POLLING',
    'STREAMING'
);

CREATE TYPE public.org_vault_status_enum AS ENUM (
    'UNINITIALIZED',
    'ACTIVE',
    'LOCKED',
    'STRANDED'
);

CREATE TYPE public.organizations_assistmode_enum AS ENUM (
    'DISABLED',
    'ORG_KEY',
    'PLATFORM_KEY'
);

CREATE TYPE public.organizations_runsprioritytier_enum AS ENUM (
    'HIGH',
    'DEFAULT',
    'LOW'
);

CREATE TYPE public.permissions_permissionenum_enum AS ENUM (
    'SUPER_ADMIN_SUPER_ADMIN',
    'PLATFORM_ADMIN',
    'PLATFORM_IMPERSONATE',
    'ORGANIZATION_READ',
    'ORGANIZATION_UPDATE',
    'ORGANIZATION_DELETE',
    'FLOW_READ',
    'FLOW_EDIT',
    'FLOW_EXECUTE',
    'FLOW_PUBLISH',
    'FLOW_DELETE',
    'MEMBERSHIP_MANAGE',
    'SECRET_MANAGE',
    'MANAGE_ORG_VAULT',
    'VIEW_ORG_VAULT_STATUS',
    'TEMPLATE_CREATE_PLATFORM',
    'TEMPLATE_CREATE_ORG',
    'TEMPLATE_EDIT',
    'TEMPLATE_DELETE',
    'CATEGORY_MANAGE',
    'ASSIST_PLATFORM_CONFIGURE',
    'ASSIST_ORG_CONFIGURE',
    'CONNECTOR_MANAGE',
    'DASHBOARD_VIEW',
    'PRO_SERVICE_QUOTE_SUBMIT',
    'PRO_SERVICE_QUOTE_VIEW',
    'PRO_SERVICE_QUOTE_ADMIN',
    'ORG_DEPENDENCY_GRAPH_READ',
    'ORG_DEPENDENCY_GRAPH_ADMIN',
    'ORG_BUDGET_MANAGE',
    'AGENT_CREATE',
    'AGENT_READ',
    'AGENT_UPDATE',
    'AGENT_DELETE'
);

CREATE TYPE public.quote_close_reason_enum AS ENUM (
    'RESOLVED',
    'REJECTED_BY_REQUESTER',
    'REJECTED_BY_ADMIN'
);

CREATE TYPE public.quote_status_enum AS ENUM (
    'OPEN',
    'IN_PROGRESS',
    'CLOSED'
);

CREATE TYPE public.roles_roleenum_enum AS ENUM (
    'VIEWER',
    'MEMBER',
    'OPERATOR',
    'ADMIN',
    'OWNER',
    'PLATFORM_ADMIN',
    'SUPER_ADMIN'
);

CREATE TYPE public.secret_access_logs_action_enum AS ENUM (
    'READ',
    'WRITE',
    'DELETE',
    'AUTH_FAILED',
    'KEK_INIT',
    'KEK_ROTATE',
    'KEK_VERIFY',
    'KEK_LOCK',
    'KEK_RECOVER',
    'DEK_WRAP',
    'DEK_UNWRAP',
    'MIGRATION_WRAP',
    'MIGRATION_ROLLBACK',
    'MIGRATION_DESTROY',
    'PHASE1_FALLBACK'
);

CREATE TYPE public.secret_access_logs_actortype_enum AS ENUM (
    'USER',
    'WORKER',
    'SYSTEM'
);

CREATE TYPE public.secret_access_logs_source_enum AS ENUM (
    'SVC',
    'RUNNER'
);

CREATE TYPE public.secret_ref_migration_state_enum AS ENUM (
    'PHASE1',
    'MIGRATING',
    'PHASE2'
);

CREATE TYPE public.secret_refs_kind_enum AS ENUM (
    'API_KEY',
    'OAUTH_TOKEN',
    'DB_PASSWORD',
    'WEBHOOK_SECRET',
    'GENERIC',
    'POLLING_SECRET'
);

CREATE TYPE public.templates_scope_enum AS ENUM (
    'PLATFORM',
    'ORG'
);

CREATE TYPE public.triggers_kind_enum AS ENUM (
    'WEBHOOK',
    'SCHEDULE',
    'QUEUE',
    'MANUAL',
    'POLLING',
    'STREAMING'
);

CREATE TYPE public.webhook_deliveries_result_enum AS ENUM (
    'ACCEPTED',
    'SIGNATURE_INVALID',
    'REPLAY_WINDOW_EXPIRED',
    'PAYLOAD_TOO_LARGE',
    'TRIGGER_DISABLED',
    'NOT_FOUND',
    'BAD_REQUEST',
    'ERROR',
    'FLOW_DELETED',
    'TRIGGER_UNPUBLISHED'
);

CREATE TABLE public.agents (
    "agentId" uuid DEFAULT gen_random_uuid() NOT NULL,
    "organizationId" uuid NOT NULL,
    name text NOT NULL,
    description text,
    status public.agent_status_enum NOT NULL,
    "registrationTokenHash" text,
    "registrationTokenExpiresAt" timestamp with time zone,
    "sessionTokenHash" text,
    "lastConnectedAt" timestamp with time zone,
    "lastConnectedFromIp" text,
    "lastDisconnectedAt" timestamp with time zone,
    "runsMaxConcurrent" integer DEFAULT 5 NOT NULL,
    "egressIpAllowlist" text[],
    "deletedDate" timestamp with time zone,
    "createdDate" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedDate" timestamp with time zone DEFAULT now() NOT NULL,
    "modifiedByUserId" uuid,
    "tokenLookupKey" text
);

CREATE TABLE public.alerts (
    "alertId" uuid DEFAULT uuidv7() NOT NULL,
    "organizationId" uuid NOT NULL,
    kind public.alerts_kind_enum NOT NULL,
    severity public.alerts_severity_enum NOT NULL,
    title text NOT NULL,
    body text,
    source public.alerts_source_enum NOT NULL,
    "sourceId" text,
    impact jsonb DEFAULT '{}'::jsonb NOT NULL,
    "ackBy" uuid,
    "ackAt" timestamp with time zone,
    "resolvedAt" timestamp with time zone,
    "relatedAlertId" uuid,
    "createdAt" timestamp with time zone DEFAULT now() NOT NULL,
    "deletedDate" timestamp with time zone,
    "createdDate" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedDate" timestamp with time zone DEFAULT now() NOT NULL,
    "modifiedByUserId" uuid,
    CONSTRAINT "CHK_21fe3f9f6d442c6d4e7e6b0163" CHECK ((("relatedAlertId" IS NULL) OR (kind = ANY (ARRAY['RUN_RECOVERED'::public.alerts_kind_enum, 'AUTH_RECOVERED'::public.alerts_kind_enum])))),
    CONSTRAINT "CHK_ee1cf4b24c8725c629c1fcb99c" CHECK ((("ackAt" IS NULL) OR ("ackBy" IS NOT NULL)))
);

CREATE TABLE public.assist_conversations (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    "organizationId" uuid NOT NULL,
    "flowId" uuid NOT NULL,
    "createdByUserId" uuid NOT NULL,
    greeted boolean DEFAULT false NOT NULL,
    archived boolean DEFAULT false NOT NULL,
    "createdAt" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.assist_messages (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    "conversationId" uuid NOT NULL,
    "organizationId" uuid NOT NULL,
    role public.assist_message_role NOT NULL,
    blocks jsonb NOT NULL,
    "inputTokens" integer,
    "outputTokens" integer,
    "costUsd" numeric(12,6),
    "modelId" text,
    "createdAt" timestamp with time zone DEFAULT now() NOT NULL,
    "cacheCreationTokens" integer,
    "cacheReadTokens" integer
);

CREATE TABLE public.assist_org_configs (
    "organizationId" uuid NOT NULL,
    provider public.assist_org_configs_provider_enum NOT NULL,
    "modelId" text NOT NULL,
    "apiKeySecretRefId" uuid,
    "updatedByUserId" uuid,
    "modifiedByUserId" uuid,
    "deletedDate" timestamp with time zone,
    "createdDate" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedDate" timestamp with time zone DEFAULT now() NOT NULL,
    "baseUrl" text
);

CREATE TABLE public.assist_platform_configs (
    "assistPlatformConfigId" uuid DEFAULT uuidv7() NOT NULL,
    provider public.assist_platform_configs_provider_enum NOT NULL,
    "modelId" text NOT NULL,
    "apiKeyVaultPath" text,
    "updatedByUserId" uuid,
    "modifiedByUserId" uuid,
    "deletedDate" timestamp with time zone,
    "createdDate" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedDate" timestamp with time zone DEFAULT now() NOT NULL,
    "baseUrl" text
);

CREATE TABLE public.categories (
    "categoryId" uuid DEFAULT uuidv7() NOT NULL,
    name character varying(64) NOT NULL,
    icon character varying(64) NOT NULL,
    color character varying(16) NOT NULL,
    description text,
    "createdBy" uuid,
    "createdAt" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.component_ai_metadata (
    "componentId" text NOT NULL,
    "aiSummary" text,
    "aiSystemPromptNotes" text,
    "createdAt" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.component_integration_minutes (
    "componentName" text NOT NULL,
    "minutesLow" integer NOT NULL,
    "minutesHigh" integer NOT NULL,
    "updatedByUserId" uuid,
    "updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.connector_instance_usages (
    "connectorInstanceUsageId" uuid DEFAULT uuidv7() NOT NULL,
    "organizationId" uuid NOT NULL,
    "connectorInstanceId" uuid NOT NULL,
    "flowId" uuid NOT NULL,
    "flowVersionId" uuid NOT NULL,
    "vertexId" text NOT NULL,
    "vertexName" text NOT NULL,
    "createdDate" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedDate" timestamp with time zone DEFAULT now() NOT NULL,
    "deletedDate" timestamp with time zone,
    "modifiedByUserId" uuid
);

CREATE TABLE public.connector_instances (
    "connectorInstanceId" uuid DEFAULT uuidv7() NOT NULL,
    "organizationId" uuid NOT NULL,
    "connectorId" uuid NOT NULL,
    name text NOT NULL,
    "secretRefId" uuid,
    enabled boolean DEFAULT true NOT NULL,
    "lastUsedAt" timestamp with time zone,
    metadata jsonb,
    "deletedDate" timestamp with time zone,
    "createdDate" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedDate" timestamp with time zone DEFAULT now() NOT NULL,
    "modifiedByUserId" uuid,
    "authType" public.connectors_authtype_enum,
    environment public.connector_instances_environment_enum DEFAULT 'PRODUCTION'::public.connector_instances_environment_enum NOT NULL,
    "lastTestStatus" public.connector_instances_lastteststatus_enum,
    "lastTestedAt" timestamp with time zone
);

CREATE TABLE public.connector_rate_limits (
    "connectorRateLimitId" uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    "connectorId" uuid NOT NULL,
    vendor text NOT NULL,
    "limitName" text NOT NULL,
    "maxRequests" integer NOT NULL,
    "windowSeconds" integer NOT NULL,
    "alertThresholdPct" integer DEFAULT 80 NOT NULL,
    notes text,
    "organizationId" uuid,
    "createdDate" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedDate" timestamp with time zone DEFAULT now() NOT NULL,
    "modifiedByUserId" uuid,
    "deletedDate" timestamp with time zone,
    CONSTRAINT "CHK_connector_rate_limits_threshold" CHECK ((("alertThresholdPct" >= 1) AND ("alertThresholdPct" <= 99)))
);

CREATE TABLE public.connectors (
    "connectorId" uuid DEFAULT uuidv7() NOT NULL,
    vendor text NOT NULL,
    "displayName" text NOT NULL,
    category public.connectors_category_enum NOT NULL,
    icon text,
    "authType" public.connectors_authtype_enum NOT NULL,
    "docsUrl" text,
    status public.connectors_status_enum DEFAULT 'GA'::public.connectors_status_enum NOT NULL,
    "deprecationNote" text,
    "deletedDate" timestamp with time zone,
    "createdDate" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedDate" timestamp with time zone DEFAULT now() NOT NULL,
    "modifiedByUserId" uuid,
    "allowedAuthTypes" text[] NOT NULL
);

CREATE TABLE public.flow_dependency_edges (
    "flowDependencyEdgeId" uuid DEFAULT uuidv7() NOT NULL,
    "organizationId" uuid NOT NULL,
    "sourceType" public.flow_dependency_edges_sourcetype_enum NOT NULL,
    "sourceId" uuid NOT NULL,
    "sourceFlowVersionId" uuid NOT NULL,
    "targetType" public.flow_dependency_edges_targettype_enum NOT NULL,
    "targetId" uuid NOT NULL,
    "edgeKind" public.flow_dependency_edges_edgekind_enum NOT NULL,
    "sourceVertexId" uuid,
    "sourceLocation" jsonb NOT NULL,
    "computedAt" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

CREATE TABLE public.flow_run_vertex_results (
    "flowRunVertexResultId" uuid DEFAULT uuidv7() CONSTRAINT "flow_run_vertex_results_flowRunVertexResultId_not_null1" NOT NULL,
    "organizationId" uuid CONSTRAINT "flow_run_vertex_results_organizationId_not_null1" NOT NULL,
    "flowRunId" uuid CONSTRAINT "flow_run_vertex_results_flowRunId_not_null1" NOT NULL,
    "vertexId" text CONSTRAINT "flow_run_vertex_results_vertexId_not_null1" NOT NULL,
    "loopVertexId" text,
    "iterationIndex" integer,
    "iterationTotal" integer,
    "componentId" text CONSTRAINT "flow_run_vertex_results_componentId_not_null1" NOT NULL,
    vendor text,
    status public.flow_run_vertex_results_status_enum CONSTRAINT flow_run_vertex_results_status_not_null1 NOT NULL,
    "startedAt" timestamp with time zone,
    "finishedAt" timestamp with time zone,
    "durationMs" integer,
    "inputSummary" jsonb,
    "outputSummary" jsonb,
    "inputPayload" jsonb,
    "outputPayload" jsonb,
    "payloadPurgedAt" timestamp with time zone,
    error jsonb,
    "skipReason" text,
    "reusedFromRunId" uuid,
    "eventSeq" bigint CONSTRAINT "flow_run_vertex_results_eventSeq_not_null1" NOT NULL,
    "inputTokens" bigint DEFAULT 0 CONSTRAINT "flow_run_vertex_results_inputTokens_not_null1" NOT NULL,
    "outputTokens" bigint DEFAULT 0 CONSTRAINT "flow_run_vertex_results_outputTokens_not_null1" NOT NULL,
    "cacheCreationTokens" bigint DEFAULT 0 CONSTRAINT "flow_run_vertex_results_cacheCreationTokens_not_null1" NOT NULL,
    "cacheReadTokens" bigint DEFAULT 0 CONSTRAINT "flow_run_vertex_results_cacheReadTokens_not_null1" NOT NULL,
    "costMicros" bigint DEFAULT 0 CONSTRAINT "flow_run_vertex_results_costMicros_not_null1" NOT NULL,
    "usageEventId" uuid,
    "modelSlug" text,
    "providerSlug" text,
    "usageOccurredAt" timestamp with time zone,
    "appliedEventSeqs" bigint[] DEFAULT '{}'::bigint[] CONSTRAINT "flow_run_vertex_results_appliedEventSeqs_not_null1" NOT NULL,
    "createdAt" timestamp with time zone DEFAULT now() CONSTRAINT "flow_run_vertex_results_createdAt_not_null1" NOT NULL,
    "updatedAt" timestamp with time zone,
    "deletedDate" timestamp with time zone,
    "createdDate" timestamp with time zone DEFAULT now() CONSTRAINT "flow_run_vertex_results_createdDate_not_null1" NOT NULL,
    "updatedDate" timestamp with time zone DEFAULT now() CONSTRAINT "flow_run_vertex_results_updatedDate_not_null1" NOT NULL,
    "modifiedByUserId" uuid
)
PARTITION BY RANGE ("createdAt");

CREATE TABLE public.flow_run_vertex_results_default (
    "flowRunVertexResultId" uuid DEFAULT uuidv7() CONSTRAINT "flow_run_vertex_results_flowRunVertexResultId_not_null1" NOT NULL,
    "organizationId" uuid CONSTRAINT "flow_run_vertex_results_organizationId_not_null1" NOT NULL,
    "flowRunId" uuid CONSTRAINT "flow_run_vertex_results_flowRunId_not_null1" NOT NULL,
    "vertexId" text CONSTRAINT "flow_run_vertex_results_vertexId_not_null1" NOT NULL,
    "loopVertexId" text,
    "iterationIndex" integer,
    "iterationTotal" integer,
    "componentId" text CONSTRAINT "flow_run_vertex_results_componentId_not_null1" NOT NULL,
    vendor text,
    status public.flow_run_vertex_results_status_enum CONSTRAINT flow_run_vertex_results_status_not_null1 NOT NULL,
    "startedAt" timestamp with time zone,
    "finishedAt" timestamp with time zone,
    "durationMs" integer,
    "inputSummary" jsonb,
    "outputSummary" jsonb,
    "inputPayload" jsonb,
    "outputPayload" jsonb,
    "payloadPurgedAt" timestamp with time zone,
    error jsonb,
    "skipReason" text,
    "reusedFromRunId" uuid,
    "eventSeq" bigint CONSTRAINT "flow_run_vertex_results_eventSeq_not_null1" NOT NULL,
    "inputTokens" bigint DEFAULT 0 CONSTRAINT "flow_run_vertex_results_inputTokens_not_null1" NOT NULL,
    "outputTokens" bigint DEFAULT 0 CONSTRAINT "flow_run_vertex_results_outputTokens_not_null1" NOT NULL,
    "cacheCreationTokens" bigint DEFAULT 0 CONSTRAINT "flow_run_vertex_results_cacheCreationTokens_not_null1" NOT NULL,
    "cacheReadTokens" bigint DEFAULT 0 CONSTRAINT "flow_run_vertex_results_cacheReadTokens_not_null1" NOT NULL,
    "costMicros" bigint DEFAULT 0 CONSTRAINT "flow_run_vertex_results_costMicros_not_null1" NOT NULL,
    "usageEventId" uuid,
    "modelSlug" text,
    "providerSlug" text,
    "usageOccurredAt" timestamp with time zone,
    "appliedEventSeqs" bigint[] DEFAULT '{}'::bigint[] CONSTRAINT "flow_run_vertex_results_appliedEventSeqs_not_null1" NOT NULL,
    "createdAt" timestamp with time zone DEFAULT now() CONSTRAINT "flow_run_vertex_results_createdAt_not_null1" NOT NULL,
    "updatedAt" timestamp with time zone,
    "deletedDate" timestamp with time zone,
    "createdDate" timestamp with time zone DEFAULT now() CONSTRAINT "flow_run_vertex_results_createdDate_not_null1" NOT NULL,
    "updatedDate" timestamp with time zone DEFAULT now() CONSTRAINT "flow_run_vertex_results_updatedDate_not_null1" NOT NULL,
    "modifiedByUserId" uuid
);

CREATE TABLE public.flow_runs (
    "flowRunId" uuid DEFAULT uuidv7() CONSTRAINT "flow_runs_flowRunId_not_null1" NOT NULL,
    "organizationId" uuid CONSTRAINT "flow_runs_organizationId_not_null1" NOT NULL,
    "flowId" uuid CONSTRAINT "flow_runs_flowId_not_null1" NOT NULL,
    "parentFlowRunId" uuid,
    "flowVersionId" uuid,
    "triggerId" uuid,
    status public.flow_runs_status_enum CONSTRAINT flow_runs_status_not_null1 NOT NULL,
    "triggeredBy" public.flow_runs_triggeredby_enum CONSTRAINT "flow_runs_triggeredBy_not_null1" NOT NULL,
    "actorUserId" uuid,
    "priorityTier" public.flow_runs_prioritytier_enum CONSTRAINT "flow_runs_priorityTier_not_null1" NOT NULL,
    kind public.flow_runs_kind_enum DEFAULT 'FULL'::public.flow_runs_kind_enum CONSTRAINT flow_runs_kind_not_null1 NOT NULL,
    "targetVertexId" text,
    inputs jsonb DEFAULT '{}'::jsonb CONSTRAINT flow_runs_inputs_not_null1 NOT NULL,
    "flowSnapshot" jsonb CONSTRAINT "flow_runs_flowSnapshot_not_null1" NOT NULL,
    result jsonb,
    "vertexConfigHashes" jsonb,
    "seedOutputs" jsonb,
    error jsonb,
    attempt integer DEFAULT 1 CONSTRAINT flow_runs_attempt_not_null1 NOT NULL,
    "maxRetries" integer DEFAULT 3 CONSTRAINT "flow_runs_maxRetries_not_null1" NOT NULL,
    "autoRetry" boolean DEFAULT true CONSTRAINT "flow_runs_autoRetry_not_null1" NOT NULL,
    "timeoutSeconds" integer,
    "workerId" text,
    "startedAt" timestamp with time zone,
    "finishedAt" timestamp with time zone,
    "heartbeatAt" timestamp with time zone,
    "enqueuedAt" timestamp with time zone DEFAULT now() CONSTRAINT "flow_runs_enqueuedAt_not_null1" NOT NULL,
    "enqueueNonce" text,
    "rescueAttempt" smallint DEFAULT 0 NOT NULL,
    "executionTargetAgentId" uuid,
    "retryAvailableAt" timestamp with time zone,
    "totalCostMicros" bigint DEFAULT 0 CONSTRAINT "flow_runs_totalCostMicros_not_null1" NOT NULL,
    "deletedDate" timestamp with time zone,
    "createdDate" timestamp with time zone DEFAULT now() CONSTRAINT "flow_runs_createdDate_not_null1" NOT NULL,
    "updatedDate" timestamp with time zone DEFAULT now() CONSTRAINT "flow_runs_updatedDate_not_null1" NOT NULL,
    "modifiedByUserId" uuid,
    CONSTRAINT "CHK_flow_runs_kind_targetVertexId" CHECK ((((kind = 'FULL'::public.flow_runs_kind_enum) AND ("targetVertexId" IS NULL)) OR ((kind = 'PARTIAL'::public.flow_runs_kind_enum) AND ("targetVertexId" IS NOT NULL))))
)
PARTITION BY RANGE ("enqueuedAt");

CREATE TABLE public.flow_runs_default (
    "flowRunId" uuid DEFAULT uuidv7() CONSTRAINT "flow_runs_flowRunId_not_null1" NOT NULL,
    "organizationId" uuid CONSTRAINT "flow_runs_organizationId_not_null1" NOT NULL,
    "flowId" uuid CONSTRAINT "flow_runs_flowId_not_null1" NOT NULL,
    "parentFlowRunId" uuid,
    "flowVersionId" uuid,
    "triggerId" uuid,
    status public.flow_runs_status_enum CONSTRAINT flow_runs_status_not_null1 NOT NULL,
    "triggeredBy" public.flow_runs_triggeredby_enum CONSTRAINT "flow_runs_triggeredBy_not_null1" NOT NULL,
    "actorUserId" uuid,
    "priorityTier" public.flow_runs_prioritytier_enum CONSTRAINT "flow_runs_priorityTier_not_null1" NOT NULL,
    kind public.flow_runs_kind_enum DEFAULT 'FULL'::public.flow_runs_kind_enum CONSTRAINT flow_runs_kind_not_null1 NOT NULL,
    "targetVertexId" text,
    inputs jsonb DEFAULT '{}'::jsonb CONSTRAINT flow_runs_inputs_not_null1 NOT NULL,
    "flowSnapshot" jsonb CONSTRAINT "flow_runs_flowSnapshot_not_null1" NOT NULL,
    result jsonb,
    "vertexConfigHashes" jsonb,
    "seedOutputs" jsonb,
    error jsonb,
    attempt integer DEFAULT 1 CONSTRAINT flow_runs_attempt_not_null1 NOT NULL,
    "maxRetries" integer DEFAULT 3 CONSTRAINT "flow_runs_maxRetries_not_null1" NOT NULL,
    "autoRetry" boolean DEFAULT true CONSTRAINT "flow_runs_autoRetry_not_null1" NOT NULL,
    "timeoutSeconds" integer,
    "workerId" text,
    "startedAt" timestamp with time zone,
    "finishedAt" timestamp with time zone,
    "heartbeatAt" timestamp with time zone,
    "enqueuedAt" timestamp with time zone DEFAULT now() CONSTRAINT "flow_runs_enqueuedAt_not_null1" NOT NULL,
    "enqueueNonce" text,
    "rescueAttempt" smallint DEFAULT 0 CONSTRAINT "flow_runs_rescueAttempt_not_null" NOT NULL,
    "executionTargetAgentId" uuid,
    "retryAvailableAt" timestamp with time zone,
    "totalCostMicros" bigint DEFAULT 0 CONSTRAINT "flow_runs_totalCostMicros_not_null1" NOT NULL,
    "deletedDate" timestamp with time zone,
    "createdDate" timestamp with time zone DEFAULT now() CONSTRAINT "flow_runs_createdDate_not_null1" NOT NULL,
    "updatedDate" timestamp with time zone DEFAULT now() CONSTRAINT "flow_runs_updatedDate_not_null1" NOT NULL,
    "modifiedByUserId" uuid,
    CONSTRAINT "CHK_flow_runs_kind_targetVertexId" CHECK ((((kind = 'FULL'::public.flow_runs_kind_enum) AND ("targetVertexId" IS NULL)) OR ((kind = 'PARTIAL'::public.flow_runs_kind_enum) AND ("targetVertexId" IS NOT NULL))))
);

CREATE TABLE public.flow_secret_bindings (
    "flowSecretBindingId" uuid DEFAULT uuidv7() NOT NULL,
    "flowId" uuid NOT NULL,
    "nodeId" text NOT NULL,
    "secretRefId" uuid NOT NULL,
    "fieldPath" text NOT NULL,
    "modifiedByUserId" uuid,
    "deletedDate" timestamp with time zone,
    "createdDate" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedDate" timestamp with time zone DEFAULT now() NOT NULL,
    "organizationId" uuid NOT NULL
);

CREATE TABLE public.flow_versions (
    "flowVersionId" uuid DEFAULT uuidv7() NOT NULL,
    "organizationId" uuid NOT NULL,
    "flowId" uuid NOT NULL,
    "versionNumber" integer NOT NULL,
    data jsonb NOT NULL,
    "publishedAt" timestamp with time zone,
    "createdByUserId" uuid NOT NULL,
    "modifiedByUserId" uuid,
    "deletedDate" timestamp with time zone,
    "createdDate" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedDate" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.flows (
    "flowId" uuid DEFAULT uuidv7() NOT NULL,
    "organizationId" uuid NOT NULL,
    name character varying NOT NULL,
    "isActive" boolean DEFAULT true NOT NULL,
    "modifiedByUserId" uuid,
    "deletedDate" timestamp with time zone,
    "createdDate" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedDate" timestamp with time zone DEFAULT now() NOT NULL,
    "basedOnTemplateId" uuid,
    description text,
    icon text,
    gradient text,
    "publishedVersionId" uuid,
    "draftVersionId" uuid,
    "isLocked" boolean DEFAULT false NOT NULL,
    "lockedByUserId" uuid,
    "lockedAt" timestamp with time zone,
    "isEphemeralTestRun" boolean DEFAULT false NOT NULL,
    "flowFailureContact" character varying(255),
    "proServiceQuoteActive" boolean DEFAULT false NOT NULL,
    "deletedAt" timestamp with time zone,
    "deletedByUserId" uuid,
    "webhookUrl" text,
    "webhookSecretRefId" uuid,
    "executionTargetAgentId" uuid
);

CREATE TABLE public.impersonation_elevations (
    id uuid DEFAULT uuidv7() NOT NULL,
    "sessionId" uuid NOT NULL,
    "requestedAt" timestamp with time zone NOT NULL,
    method character varying(8) NOT NULL,
    route character varying(256) NOT NULL,
    "routeParams" jsonb,
    reason text NOT NULL,
    outcome character varying(16) NOT NULL
);

CREATE TABLE public.impersonation_sessions (
    id uuid DEFAULT uuidv7() NOT NULL,
    "adminUserId" uuid NOT NULL,
    "targetUserId" uuid NOT NULL,
    "targetOrgId" uuid NOT NULL,
    reason text NOT NULL,
    "startedAt" timestamp with time zone NOT NULL,
    "expiresAt" timestamp with time zone NOT NULL,
    "lastActivityAt" timestamp with time zone NOT NULL,
    "endedAt" timestamp with time zone,
    "endReason" character varying(16)
);

CREATE TABLE public.org_pro_service_configs (
    "organizationId" uuid NOT NULL,
    "rateLowPerHour" numeric(10,2),
    "rateHighPerHour" numeric(10,2),
    "updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.org_vault_recovery_shares (
    "shareId" uuid DEFAULT uuidv7() NOT NULL,
    "organizationId" uuid NOT NULL,
    "shareIndex" smallint NOT NULL,
    "totalShares" smallint NOT NULL,
    threshold smallint NOT NULL,
    "holderHint" text,
    "createdAt" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.organization_vaults (
    "orgVaultId" uuid DEFAULT uuidv7() NOT NULL,
    "organizationId" uuid NOT NULL,
    "transitKeyName" text NOT NULL,
    "kekVersion" integer DEFAULT 1 NOT NULL,
    status public.org_vault_status_enum DEFAULT 'UNINITIALIZED'::public.org_vault_status_enum NOT NULL,
    "canaryCiphertext" text,
    "canaryExpected" text DEFAULT 'kf-canary-v1'::text NOT NULL,
    "vaultEntityId" text,
    "pendingCanaryCiphertext" text,
    "pendingKekVersion" integer,
    "rotatedAt" timestamp with time zone,
    "createdAt" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.organizations (
    "organizationId" uuid DEFAULT uuidv7() NOT NULL,
    name character varying NOT NULL,
    slug character varying NOT NULL,
    "isActive" boolean DEFAULT true NOT NULL,
    "modifiedByUserId" uuid,
    "deletedDate" timestamp with time zone,
    "createdDate" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedDate" timestamp with time zone DEFAULT now() NOT NULL,
    "runsMaxConcurrent" integer DEFAULT 5 NOT NULL,
    "runsPriorityTier" public.organizations_runsprioritytier_enum DEFAULT 'DEFAULT'::public.organizations_runsprioritytier_enum NOT NULL,
    "assistMode" public.organizations_assistmode_enum DEFAULT 'PLATFORM_KEY'::public.organizations_assistmode_enum NOT NULL,
    "flowFailureContacts" text[] DEFAULT '{}'::text[] NOT NULL,
    "externalOrgId" character varying(128)
);

CREATE TABLE public.permissions (
    "permissionId" uuid DEFAULT uuidv7() NOT NULL,
    name character varying NOT NULL,
    description character varying,
    "permissionENUM" public.permissions_permissionenum_enum NOT NULL,
    "modifiedByUserId" uuid,
    "deletedDate" timestamp with time zone,
    "createdDate" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedDate" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.platform_audit_logs (
    id uuid DEFAULT uuidv7() NOT NULL,
    "createdAt" timestamp with time zone DEFAULT now() NOT NULL,
    "actorUserId" uuid NOT NULL,
    "actorRole" character varying(32) NOT NULL,
    action character varying(128) NOT NULL,
    "targetOrgId" uuid,
    "targetResourceType" character varying(32),
    "targetResourceId" character varying(128),
    metadata jsonb,
    "impersonationSessionId" uuid
);

CREATE TABLE public.platform_event_logs (
    id uuid DEFAULT uuidv7() NOT NULL,
    "occurredAt" timestamp with time zone NOT NULL,
    "eventName" character varying(128) NOT NULL,
    "organizationId" uuid,
    "actorUserId" uuid,
    payload jsonb NOT NULL,
    "redactionStatus" character varying(16) DEFAULT 'redacted'::character varying NOT NULL,
    "impersonationSessionId" uuid
);

CREATE TABLE public.platform_health_transition (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    entity_id character varying(64) NOT NULL,
    from_status character varying(16) NOT NULL,
    to_status character varying(16) NOT NULL,
    at_ts timestamp with time zone NOT NULL,
    error_summary character varying(200),
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT platform_health_transition_from_status_check CHECK (((from_status)::text = ANY ((ARRAY['up'::character varying, 'down'::character varying, 'unknown'::character varying])::text[]))),
    CONSTRAINT platform_health_transition_to_status_check CHECK (((to_status)::text = ANY ((ARRAY['up'::character varying, 'down'::character varying])::text[])))
);

CREATE TABLE public.platform_settings (
    key character varying(128) NOT NULL,
    value text NOT NULL,
    description text,
    "updatedAt" timestamp with time zone DEFAULT now() CONSTRAINT platform_settings_updated_at_not_null NOT NULL,
    "updatedBy" uuid
);

CREATE TABLE public.pro_service_quote_settings (
    id text NOT NULL,
    "defaultRateLowPerHour" numeric(10,2),
    "defaultRateHighPerHour" numeric(10,2),
    "webhookUrl" text,
    "webhookSecretEncrypted" text,
    "updatedByUserId" uuid,
    "updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT ck_pro_service_quote_settings_singleton CHECK ((id = 'singleton'::text))
);

CREATE TABLE public.pro_service_quotes (
    id uuid DEFAULT uuidv7() NOT NULL,
    "organizationId" uuid NOT NULL,
    "flowId" uuid,
    "requesterUserId" uuid NOT NULL,
    status public.quote_status_enum DEFAULT 'OPEN'::public.quote_status_enum NOT NULL,
    "assignedAdminUserId" uuid,
    "estimatedMinutesLow" integer NOT NULL,
    "estimatedMinutesHigh" integer NOT NULL,
    "rateLowPerHour" numeric(10,2),
    "rateHighPerHour" numeric(10,2),
    "headlineSummary" character varying(240) NOT NULL,
    narrative text NOT NULL,
    "conversationSummary" text,
    "orgNotes" text,
    "adminNotes" text,
    "submittedAt" timestamp with time zone NOT NULL,
    "inProgressAt" timestamp with time zone,
    "closedAt" timestamp with time zone,
    "closedByUserId" uuid,
    "closeReason" public.quote_close_reason_enum,
    "createdAt" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.refresh_token_sessions (
    "refreshTokenSessionId" uuid DEFAULT uuidv7() NOT NULL,
    platform character varying(16) DEFAULT 'web'::character varying NOT NULL,
    "deviceInfo" character varying(512),
    "lastUsed" timestamp with time zone DEFAULT now() NOT NULL,
    "expiresAt" timestamp with time zone NOT NULL,
    "userId" uuid NOT NULL,
    "modifiedByUserId" uuid,
    "deletedDate" timestamp with time zone,
    "createdDate" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedDate" timestamp with time zone DEFAULT now() NOT NULL,
    "jtiSha256" character varying(64) NOT NULL
);

CREATE TABLE public.role_memberships (
    "roleMembershipId" uuid DEFAULT uuidv7() NOT NULL,
    "roleId" uuid NOT NULL,
    "userId" uuid NOT NULL,
    "organizationId" uuid,
    "isActive" boolean DEFAULT true NOT NULL,
    "deactivatedAt" timestamp with time zone,
    "modifiedByUserId" uuid,
    "deletedDate" timestamp with time zone,
    "createdDate" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedDate" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.role_permissions (
    "rolePermissionId" uuid DEFAULT uuidv7() NOT NULL,
    "roleId" uuid NOT NULL,
    "permissionId" uuid NOT NULL,
    "modifiedByUserId" uuid,
    "deletedDate" timestamp with time zone,
    "createdDate" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedDate" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.roles (
    "roleId" uuid DEFAULT uuidv7() NOT NULL,
    name character varying NOT NULL,
    description character varying,
    "roleENUM" public.roles_roleenum_enum,
    "modifiedByUserId" uuid,
    "deletedDate" timestamp with time zone,
    "createdDate" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedDate" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.run_artifact (
    "runArtifactId" uuid DEFAULT uuidv7() CONSTRAINT "run_artifact_runArtifactId_not_null1" NOT NULL,
    "organizationId" uuid CONSTRAINT "run_artifact_organizationId_not_null1" NOT NULL,
    "flowRunId" uuid CONSTRAINT "run_artifact_flowRunId_not_null1" NOT NULL,
    "vertexId" character varying(64) CONSTRAINT "run_artifact_vertexId_not_null1" NOT NULL,
    "destinationKind" public.destination_kind_enum CONSTRAINT "run_artifact_destinationKind_not_null1" NOT NULL,
    "destinationRef" jsonb CONSTRAINT "run_artifact_destinationRef_not_null1" NOT NULL,
    filename character varying(255) CONSTRAINT run_artifact_filename_not_null1 NOT NULL,
    "mimeType" character varying(127) CONSTRAINT "run_artifact_mimeType_not_null1" NOT NULL,
    "sizeBytes" bigint CONSTRAINT "run_artifact_sizeBytes_not_null1" NOT NULL,
    checksum character varying(64) CONSTRAINT run_artifact_checksum_not_null1 NOT NULL,
    "createdAt" timestamp with time zone DEFAULT now() CONSTRAINT "run_artifact_createdAt_not_null1" NOT NULL,
    "expiresAt" timestamp with time zone,
    "metadataJson" jsonb,
    "deletedDate" timestamp with time zone,
    "createdDate" timestamp with time zone DEFAULT now() CONSTRAINT "run_artifact_createdDate_not_null1" NOT NULL,
    "updatedDate" timestamp with time zone DEFAULT now() CONSTRAINT "run_artifact_updatedDate_not_null1" NOT NULL,
    "modifiedByUserId" uuid
)
PARTITION BY RANGE ("createdAt");

CREATE TABLE public.run_artifact_default (
    "runArtifactId" uuid DEFAULT uuidv7() CONSTRAINT "run_artifact_runArtifactId_not_null1" NOT NULL,
    "organizationId" uuid CONSTRAINT "run_artifact_organizationId_not_null1" NOT NULL,
    "flowRunId" uuid CONSTRAINT "run_artifact_flowRunId_not_null1" NOT NULL,
    "vertexId" character varying(64) CONSTRAINT "run_artifact_vertexId_not_null1" NOT NULL,
    "destinationKind" public.destination_kind_enum CONSTRAINT "run_artifact_destinationKind_not_null1" NOT NULL,
    "destinationRef" jsonb CONSTRAINT "run_artifact_destinationRef_not_null1" NOT NULL,
    filename character varying(255) CONSTRAINT run_artifact_filename_not_null1 NOT NULL,
    "mimeType" character varying(127) CONSTRAINT "run_artifact_mimeType_not_null1" NOT NULL,
    "sizeBytes" bigint CONSTRAINT "run_artifact_sizeBytes_not_null1" NOT NULL,
    checksum character varying(64) CONSTRAINT run_artifact_checksum_not_null1 NOT NULL,
    "createdAt" timestamp with time zone DEFAULT now() CONSTRAINT "run_artifact_createdAt_not_null1" NOT NULL,
    "expiresAt" timestamp with time zone,
    "metadataJson" jsonb,
    "deletedDate" timestamp with time zone,
    "createdDate" timestamp with time zone DEFAULT now() CONSTRAINT "run_artifact_createdDate_not_null1" NOT NULL,
    "updatedDate" timestamp with time zone DEFAULT now() CONSTRAINT "run_artifact_updatedDate_not_null1" NOT NULL,
    "modifiedByUserId" uuid
);

CREATE TABLE public.runners (
    "runnerId" uuid DEFAULT gen_random_uuid() NOT NULL,
    hostname text NOT NULL,
    "selfHosted" boolean DEFAULT false NOT NULL,
    "capabilities" text[],
    "lastHeartbeatAt" timestamp with time zone,
    active boolean DEFAULT true NOT NULL,
    "createdAt" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.secret_access_logs (
    "accessLogId" uuid DEFAULT uuidv7() NOT NULL,
    "organizationId" uuid,
    "secretRefId" uuid,
    "actorType" public.secret_access_logs_actortype_enum NOT NULL,
    "actorId" text NOT NULL,
    action public.secret_access_logs_action_enum NOT NULL,
    source public.secret_access_logs_source_enum NOT NULL,
    "ipAddress" inet,
    succeeded boolean NOT NULL,
    "errorReason" text,
    "createdAt" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.secret_refs (
    "secretRefId" uuid DEFAULT uuidv7() NOT NULL,
    "organizationId" uuid NOT NULL,
    name text NOT NULL,
    kind public.secret_refs_kind_enum NOT NULL,
    "vaultPath" text NOT NULL,
    "isActive" boolean DEFAULT true NOT NULL,
    "modifiedByUserId" uuid,
    "deletedDate" timestamp with time zone,
    "createdDate" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedDate" timestamp with time zone DEFAULT now() NOT NULL,
    "wrappedDek" text,
    "kekVersion" integer,
    "migrationState" public.secret_ref_migration_state_enum DEFAULT 'PHASE1'::public.secret_ref_migration_state_enum NOT NULL,
    "pendingKvDestroyVersion" integer,
    CONSTRAINT "CK_secret_refs_phase2_envelope" CHECK ((("migrationState" <> 'PHASE2'::public.secret_ref_migration_state_enum) OR (("wrappedDek" IS NOT NULL) AND ("kekVersion" IS NOT NULL)))),
    CONSTRAINT "CK_secret_refs_pending_destroy_phase2" CHECK ((("pendingKvDestroyVersion" IS NULL) OR ("migrationState" = 'PHASE2'::public.secret_ref_migration_state_enum)))
);

CREATE TABLE public.template_categories (
    "templateId" uuid NOT NULL,
    "categoryId" uuid NOT NULL
);

CREATE TABLE public.templates (
    "templateId" uuid DEFAULT uuidv7() NOT NULL,
    scope public.templates_scope_enum NOT NULL,
    "organizationId" uuid,
    name character varying(255) NOT NULL,
    description text,
    icon character varying(64),
    gradient character varying(32),
    nodes jsonb NOT NULL,
    edges jsonb NOT NULL,
    "createdBy" uuid,
    "updatedBy" uuid,
    "archivedAt" timestamp with time zone,
    "deletedAt" timestamp with time zone,
    "createdAt" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
    "aiSummary" text,
    "aiUsageNotes" text,
    "lockVersion" integer NOT NULL,
    CONSTRAINT ck_template_scope_org_coherence CHECK ((((scope = 'PLATFORM'::public.templates_scope_enum) AND ("organizationId" IS NULL)) OR ((scope = 'ORG'::public.templates_scope_enum) AND ("organizationId" IS NOT NULL))))
);

CREATE TABLE public.token_webhook_configs (
    "organizationId" uuid NOT NULL,
    "tokenSvcOrgId" uuid,
    "alertWebhookSecret" text NOT NULL,
    "billingWebhookSecret" text NOT NULL,
    "createdAt" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.trigger_poll_cursors (
    id uuid DEFAULT uuidv7() NOT NULL,
    "triggerId" uuid NOT NULL,
    "cursorValue" text,
    "organizationId" uuid NOT NULL,
    "createdAt" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedAt" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.triggers (
    "triggerId" uuid DEFAULT uuidv7() NOT NULL,
    "organizationId" uuid NOT NULL,
    "flowId" uuid NOT NULL,
    "vertexId" text NOT NULL,
    kind public.triggers_kind_enum NOT NULL,
    name text,
    enabled boolean DEFAULT true NOT NULL,
    config jsonb DEFAULT '{}'::jsonb NOT NULL,
    "signingSecretRefId" uuid,
    "lastTriggeredAt" timestamp with time zone,
    "deletedDate" timestamp with time zone,
    "createdDate" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedDate" timestamp with time zone DEFAULT now() NOT NULL,
    "modifiedByUserId" uuid,
    "pollingSecretRefId" uuid
);

CREATE TABLE public.users (
    "userId" uuid DEFAULT uuidv7() NOT NULL,
    "emailOrUserName" character varying NOT NULL,
    name character varying NOT NULL,
    "hashedPassword" character varying,
    "verificationCode" uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    "verificationCodeExpiry" timestamp with time zone,
    "userVerified" boolean DEFAULT false NOT NULL,
    "googleUserId" character varying,
    "appleUserId" character varying,
    "facebookUserId" character varying,
    "tokenVersion" integer DEFAULT 0 NOT NULL,
    "preferredLanguage" character varying(5),
    "preferredTheme" character varying(16),
    "notificationPreferences" jsonb,
    "isAccountActive" boolean DEFAULT true NOT NULL,
    "modifiedByUserId" uuid,
    "deletedDate" timestamp with time zone,
    "createdDate" timestamp with time zone DEFAULT now() NOT NULL,
    "updatedDate" timestamp with time zone DEFAULT now() NOT NULL,
    "passwordResetCodeHash" text,
    "passwordResetCodeExpiresAt" timestamp with time zone
);

CREATE TABLE public.webhook_deliveries (
    "webhookDeliveryId" uuid DEFAULT uuidv7() NOT NULL,
    "organizationId" uuid,
    "triggerId" uuid,
    "flowId" uuid,
    "flowRunId" uuid,
    result public.webhook_deliveries_result_enum NOT NULL,
    "receivedAt" timestamp with time zone DEFAULT now() NOT NULL,
    "sourceIp" text,
    "userAgent" text,
    "bodyHash" text,
    "sigHeader" text,
    status integer NOT NULL,
    "latencyMs" integer,
    "errorMessage" text,
    direction character varying(10) DEFAULT 'inbound'::character varying NOT NULL
);

ALTER TABLE ONLY public.flow_run_vertex_results ATTACH PARTITION public.flow_run_vertex_results_default DEFAULT;

ALTER TABLE ONLY public.flow_runs ATTACH PARTITION public.flow_runs_default DEFAULT;

ALTER TABLE ONLY public.run_artifact ATTACH PARTITION public.run_artifact_default DEFAULT;

ALTER TABLE ONLY public.roles
    ADD CONSTRAINT "PK_063641821e80743e4c3eb788515" PRIMARY KEY ("roleId");

ALTER TABLE ONLY public.org_vault_recovery_shares
    ADD CONSTRAINT "PK_0a41809b242143de98cbf80462e" PRIMARY KEY ("shareId");

ALTER TABLE ONLY public.categories
    ADD CONSTRAINT "PK_10c1b454629a8cef1a75818564c" PRIMARY KEY ("categoryId");

ALTER TABLE ONLY public.templates
    ADD CONSTRAINT "PK_11c1b126d78371d296e4ec0dbdf" PRIMARY KEY ("templateId");

ALTER TABLE ONLY public.role_memberships
    ADD CONSTRAINT "PK_28c41349f329e39eb6ab9c1d42e" PRIMARY KEY ("roleMembershipId");

ALTER TABLE ONLY public.template_categories
    ADD CONSTRAINT "PK_33d11233cc84cc01dea6cd1493c" PRIMARY KEY ("templateId", "categoryId");

ALTER TABLE ONLY public.refresh_token_sessions
    ADD CONSTRAINT "PK_41f2737727db06c1ac2fbbbd1c9" PRIMARY KEY ("refreshTokenSessionId");

ALTER TABLE ONLY public.organizations
    ADD CONSTRAINT "PK_451fcf43681806be08c228ef8ea" PRIMARY KEY ("organizationId");

ALTER TABLE ONLY public.flow_secret_bindings
    ADD CONSTRAINT "PK_91f459f1089ea55b3d41b7f3bc2" PRIMARY KEY ("flowSecretBindingId");

ALTER TABLE ONLY public.component_ai_metadata
    ADD CONSTRAINT "PK_9af692889c5bc215bc9b3114b4d" PRIMARY KEY ("componentId");

ALTER TABLE ONLY public.users
    ADD CONSTRAINT "PK_a06d29e81a4b836dddfd684ab87" PRIMARY KEY ("userId");

ALTER TABLE ONLY public.permissions
    ADD CONSTRAINT "PK_a55c3b2e8348cb9fd2096e890ab" PRIMARY KEY ("permissionId");

ALTER TABLE ONLY public.alerts
    ADD CONSTRAINT "PK_alerts" PRIMARY KEY ("alertId");

ALTER TABLE ONLY public.organization_vaults
    ADD CONSTRAINT "PK_c010abfbb6842bfc4257c37d5d2" PRIMARY KEY ("orgVaultId");

ALTER TABLE ONLY public.connector_instances
    ADD CONSTRAINT "PK_connector_instances" PRIMARY KEY ("connectorInstanceId");

ALTER TABLE ONLY public.connector_rate_limits
    ADD CONSTRAINT "PK_connector_rate_limits" PRIMARY KEY ("connectorRateLimitId");

ALTER TABLE ONLY public.connectors
    ADD CONSTRAINT "PK_connectors" PRIMARY KEY ("connectorId");

ALTER TABLE ONLY public.role_permissions
    ADD CONSTRAINT "PK_d2259a9d138470796aed002c670" PRIMARY KEY ("rolePermissionId");

ALTER TABLE ONLY public.flows
    ADD CONSTRAINT "PK_d42bc63faf04df5e8a9b1fb3de8" PRIMARY KEY ("flowId");

ALTER TABLE ONLY public.secret_refs
    ADD CONSTRAINT "PK_e7cfc6bcef48c52db2dda3bffa0" PRIMARY KEY ("secretRefId");

ALTER TABLE ONLY public.flow_dependency_edges
    ADD CONSTRAINT "PK_flow_dependency_edges" PRIMARY KEY ("flowDependencyEdgeId");

ALTER TABLE ONLY public.flow_run_vertex_results
    ADD CONSTRAINT "PK_flow_run_vertex_results" PRIMARY KEY ("flowRunVertexResultId", "createdAt");

ALTER TABLE ONLY public.flow_runs
    ADD CONSTRAINT "PK_flow_runs" PRIMARY KEY ("flowRunId", "enqueuedAt");

ALTER TABLE ONLY public.flow_versions
    ADD CONSTRAINT "PK_flow_versions" PRIMARY KEY ("flowVersionId");

ALTER TABLE ONLY public.run_artifact
    ADD CONSTRAINT "PK_run_artifact" PRIMARY KEY ("runArtifactId", "createdAt");

ALTER TABLE ONLY public.runners
    ADD CONSTRAINT "PK_runners" PRIMARY KEY ("runnerId");

ALTER TABLE ONLY public.token_webhook_configs
    ADD CONSTRAINT "PK_token_webhook_configs" PRIMARY KEY ("organizationId");

ALTER TABLE ONLY public.trigger_poll_cursors
    ADD CONSTRAINT "PK_trigger_poll_cursors" PRIMARY KEY (id);

ALTER TABLE ONLY public.triggers
    ADD CONSTRAINT "PK_triggers" PRIMARY KEY ("triggerId");

ALTER TABLE ONLY public.webhook_deliveries
    ADD CONSTRAINT "PK_webhook_deliveries" PRIMARY KEY ("webhookDeliveryId");

ALTER TABLE ONLY public.flow_versions
    ADD CONSTRAINT "UQ_9ff21dc4aaf37f4214c14090ade" UNIQUE ("flowId", "versionNumber");

ALTER TABLE ONLY public.connector_instances
    ADD CONSTRAINT "UQ_connector_instances_org_name" UNIQUE ("organizationId", name);

ALTER TABLE ONLY public.connectors
    ADD CONSTRAINT "UQ_connectors_vendor" UNIQUE (vendor);

ALTER TABLE ONLY public.flow_secret_bindings
    ADD CONSTRAINT "UQ_flow_secret_bindings_flow_node_field" UNIQUE ("flowId", "nodeId", "fieldPath");

ALTER TABLE ONLY public.organization_vaults
    ADD CONSTRAINT "UQ_organization_vaults_org" UNIQUE ("organizationId");

ALTER TABLE ONLY public.trigger_poll_cursors
    ADD CONSTRAINT "UQ_trigger_poll_cursors_triggerId" UNIQUE ("triggerId");

ALTER TABLE ONLY public.agents
    ADD CONSTRAINT agents_pkey PRIMARY KEY ("agentId");

ALTER TABLE ONLY public.assist_conversations
    ADD CONSTRAINT assist_conversations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.assist_messages
    ADD CONSTRAINT assist_messages_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.assist_org_configs
    ADD CONSTRAINT assist_org_configs_pkey PRIMARY KEY ("organizationId");

ALTER TABLE ONLY public.assist_platform_configs
    ADD CONSTRAINT assist_platform_configs_pkey PRIMARY KEY ("assistPlatformConfigId");

ALTER TABLE ONLY public.connector_instance_usages
    ADD CONSTRAINT connector_instance_usages_pkey PRIMARY KEY ("connectorInstanceUsageId");

ALTER TABLE ONLY public.flow_run_vertex_results_default
    ADD CONSTRAINT flow_run_vertex_results_default_pkey PRIMARY KEY ("flowRunVertexResultId", "createdAt");

ALTER TABLE ONLY public.flow_runs_default
    ADD CONSTRAINT flow_runs_default_pkey PRIMARY KEY ("flowRunId", "enqueuedAt");

ALTER TABLE ONLY public.impersonation_elevations
    ADD CONSTRAINT impersonation_elevations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.impersonation_sessions
    ADD CONSTRAINT impersonation_sessions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.component_integration_minutes
    ADD CONSTRAINT pk_component_integration_minutes PRIMARY KEY ("componentName");

ALTER TABLE ONLY public.org_pro_service_configs
    ADD CONSTRAINT pk_org_pro_service_configs PRIMARY KEY ("organizationId");

ALTER TABLE ONLY public.pro_service_quote_settings
    ADD CONSTRAINT pk_pro_service_quote_settings PRIMARY KEY (id);

ALTER TABLE ONLY public.pro_service_quotes
    ADD CONSTRAINT pk_pro_service_quotes PRIMARY KEY (id);

ALTER TABLE ONLY public.platform_audit_logs
    ADD CONSTRAINT platform_audit_logs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.platform_event_logs
    ADD CONSTRAINT platform_event_logs_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.platform_health_transition
    ADD CONSTRAINT platform_health_transition_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.platform_settings
    ADD CONSTRAINT platform_settings_pkey PRIMARY KEY (key);

ALTER TABLE ONLY public.run_artifact_default
    ADD CONSTRAINT run_artifact_default_pkey PRIMARY KEY ("runArtifactId", "createdAt");

ALTER TABLE ONLY public.secret_access_logs
    ADD CONSTRAINT secret_access_logs_pkey PRIMARY KEY ("accessLogId");

CREATE INDEX "IDX_05e1926efd734e5a19efda7680" ON public.flow_versions USING btree ("organizationId");

CREATE INDEX "IDX_14fd238fb8fd758e4022a48669" ON public.flow_secret_bindings USING btree ("organizationId");

CREATE INDEX "IDX_1b476c1771d0790044cf7e6e88" ON public.template_categories USING btree ("templateId");

CREATE INDEX "IDX_1b7c8e48218dfe6fce78ea8ebe" ON public.templates USING btree ("organizationId");

CREATE INDEX "IDX_1c2642fd7d64c0f3b7d98abcab" ON public.connector_instances USING btree ("connectorId");

CREATE UNIQUE INDEX "IDX_1f6bae8ed5c9ca9a6056a901f2" ON public.organization_vaults USING btree ("organizationId");

CREATE INDEX "IDX_20d6685d839579526051c07fea" ON public.template_categories USING btree ("categoryId");

CREATE INDEX "IDX_2acb9ce7dd47fff6638dfa2e1c" ON public.users USING btree ("emailOrUserName");

CREATE INDEX "IDX_508b4bb4adc73c5408ddcbe94f" ON public.secret_access_logs USING btree ("secretRefId", "createdAt");

CREATE UNIQUE INDEX "IDX_6c32a021cc498e5e230a63a662" ON public.refresh_token_sessions USING btree ("jtiSha256");

CREATE INDEX "IDX_80741fe185f9aa1e8c457f221f" ON public.triggers USING btree ("organizationId");

CREATE INDEX "IDX_8506ca6b9fa9a493cd45c397f6" ON public.flows USING btree ("organizationId");

CREATE UNIQUE INDEX "IDX_8a709db0f8de7bf896ca9c587f" ON public.permissions USING btree ("permissionENUM");

CREATE UNIQUE INDEX "IDX_963693341bd612aa01ddf3a4b6" ON public.organizations USING btree (slug);

CREATE INDEX "IDX_9d1b45e10ec457910a09fe9222" ON public.flow_secret_bindings USING btree ("secretRefId");

CREATE INDEX "IDX_9df45dc58fbd3879ee3919343d" ON public.templates USING btree ("archivedAt");

CREATE INDEX "IDX_a1dbe370ab2edff6b503dc5e4c" ON public.secret_refs USING btree ("organizationId");

CREATE INDEX "IDX_a6dfaef0dc9687415d6b4648bd" ON public.webhook_deliveries USING btree ("organizationId");

CREATE INDEX "IDX_agents_org_status" ON public.agents USING btree ("organizationId", status);

CREATE INDEX "IDX_agents_status" ON public.agents USING btree (status);

CREATE INDEX "IDX_alerts_org_createdAt" ON public.alerts USING btree ("organizationId", "createdAt" DESC);

CREATE INDEX "IDX_alerts_sourceId" ON public.alerts USING btree ("sourceId");

CREATE INDEX "IDX_b4dde3b2486650dce00bf12f33" ON public.flow_versions USING btree ("flowId");

CREATE INDEX "IDX_b633f6ed4d2699ffd1ad8789d5" ON public.connector_instances USING btree ("organizationId");

CREATE INDEX "IDX_c6f8e67f6483a76b9cb51a5daf" ON public.role_memberships USING btree ("userId", "organizationId");

CREATE INDEX "IDX_crl_organization_id" ON public.connector_rate_limits USING btree ("organizationId");

CREATE INDEX "IDX_crl_vendor" ON public.connector_rate_limits USING btree (vendor);

CREATE INDEX "IDX_d1166810b742b4c9bc90b87f61" ON public.org_vault_recovery_shares USING btree ("organizationId", "shareIndex");

CREATE INDEX "IDX_d2d82230c93da52e496862ead6" ON public.org_vault_recovery_shares USING btree ("organizationId");

CREATE INDEX "IDX_d63d203aeeae77959d5df83a74" ON public.templates USING btree ("createdBy");

CREATE INDEX "IDX_e4ee1263a837cfe8210e0b7c4f" ON public.secret_access_logs USING btree ("organizationId", "createdAt");

CREATE INDEX "IDX_eb3371cf94efe49703fc433696" ON public.flow_secret_bindings USING btree ("flowId");

CREATE INDEX "IDX_f221fe8206fd323ccf7d2d30aa" ON public.flows USING btree ("basedOnTemplateId");

CREATE INDEX "IDX_fb69fc5cdf3d7351b17eb5e906" ON public.categories USING btree ("createdBy");

CREATE INDEX "IDX_flow_run_vertex_results_componentId_status_createdAt" ON ONLY public.flow_run_vertex_results USING btree ("componentId", status, "createdAt");

CREATE INDEX "IDX_flow_run_vertex_results_flowRunId_eventSeq" ON ONLY public.flow_run_vertex_results USING btree ("flowRunId", "eventSeq");

CREATE INDEX "IDX_flow_run_vertex_results_organizationId_createdAt" ON ONLY public.flow_run_vertex_results USING btree ("organizationId", "createdAt");

CREATE INDEX "IDX_flow_runs_executionTargetAgentId" ON ONLY public.flow_runs USING btree ("executionTargetAgentId");

CREATE INDEX "IDX_flow_runs_flowVersionId" ON ONLY public.flow_runs USING btree ("flowVersionId");

CREATE INDEX "IDX_flow_runs_org_status" ON ONLY public.flow_runs USING btree ("organizationId", status);

CREATE INDEX "IDX_flow_runs_parentFlowRunId" ON ONLY public.flow_runs USING btree ("parentFlowRunId");

CREATE INDEX "IDX_flow_runs_status_heartbeat" ON ONLY public.flow_runs USING btree (status, "heartbeatAt");

CREATE INDEX "IDX_flow_runs_status_enqueued" ON ONLY public.flow_runs USING btree (status, "enqueuedAt");

CREATE INDEX "IDX_flows_agent" ON public.flows USING btree ("executionTargetAgentId");

CREATE INDEX "IDX_flows_deletedAt" ON public.flows USING btree ("deletedAt");

CREATE INDEX "IDX_run_artifact_flowRunId" ON ONLY public.run_artifact USING btree ("flowRunId");

CREATE INDEX "IDX_run_artifact_organizationId" ON ONLY public.run_artifact USING btree ("organizationId");

CREATE INDEX "IDX_runners_hostname" ON public.runners USING btree (hostname);

CREATE INDEX "IX_connector_instance_usages_flowVersion" ON public.connector_instance_usages USING btree ("flowVersionId");

CREATE INDEX "IX_connector_instance_usages_org_instance" ON public.connector_instance_usages USING btree ("organizationId", "connectorInstanceId");

CREATE INDEX "IX_connector_instances_org_connector" ON public.connector_instances USING btree ("organizationId", "connectorId");

CREATE INDEX "IX_flow_dependency_edges_org_source" ON public.flow_dependency_edges USING btree ("organizationId", "sourceType", "sourceId");

CREATE INDEX "IX_flow_dependency_edges_org_target" ON public.flow_dependency_edges USING btree ("organizationId", "targetType", "targetId");

CREATE INDEX "IX_flow_dependency_edges_sourceId" ON public.flow_dependency_edges USING btree ("sourceId");

CREATE INDEX "IX_flow_secret_bindings_secretRef_flow" ON public.flow_secret_bindings USING btree ("secretRefId", "flowId");

CREATE INDEX "IX_trigger_poll_cursors_organizationId" ON public.trigger_poll_cursors USING btree ("organizationId");

CREATE INDEX "IX_triggers_flow" ON public.triggers USING btree ("flowId");

CREATE INDEX "IX_triggers_org_kind" ON public.triggers USING btree ("organizationId", kind);

CREATE INDEX "IX_webhook_deliveries_direction_result_received" ON public.webhook_deliveries USING btree (direction, result, "receivedAt" DESC);

CREATE INDEX "IX_webhook_deliveries_received" ON public.webhook_deliveries USING btree ("receivedAt");

CREATE INDEX "IX_webhook_deliveries_trigger_received" ON public.webhook_deliveries USING btree ("triggerId", "receivedAt");

CREATE UNIQUE INDEX "UQ_connector_instance_usages_version_vertex" ON public.connector_instance_usages USING btree ("flowVersionId", "vertexId");

CREATE UNIQUE INDEX "UQ_crl_global_default" ON public.connector_rate_limits USING btree ("connectorId", "limitName") WHERE ("organizationId" IS NULL);

CREATE UNIQUE INDEX "UQ_crl_per_org" ON public.connector_rate_limits USING btree ("connectorId", "limitName", "organizationId") WHERE ("organizationId" IS NOT NULL);

CREATE UNIQUE INDEX "UQ_flow_dependency_edges_identity_no_vertex" ON public.flow_dependency_edges USING btree ("organizationId", "sourceId", "targetId", "edgeKind") WHERE ("sourceVertexId" IS NULL);

CREATE UNIQUE INDEX "UQ_flow_dependency_edges_identity_vertex" ON public.flow_dependency_edges USING btree ("organizationId", "sourceId", "targetId", "edgeKind", "sourceVertexId") WHERE ("sourceVertexId" IS NOT NULL);

CREATE UNIQUE INDEX "UQ_secret_refs_org_name" ON public.secret_refs USING btree ("organizationId", name) WHERE ("isActive" = true);

CREATE UNIQUE INDEX assist_conversations_active_per_flow ON public.assist_conversations USING btree ("organizationId", "flowId") WHERE (archived = false);

CREATE INDEX assist_messages_by_conversation ON public.assist_messages USING btree ("conversationId", "createdAt");

CREATE INDEX idx_flow_run_vertex_result_run_vertex_iter ON ONLY public.flow_run_vertex_results USING btree ("flowRunId", "vertexId", "iterationIndex");

CREATE INDEX "flow_run_vertex_results_defau_flowRunId_vertexId_iterationI_idx" ON public.flow_run_vertex_results_default USING btree ("flowRunId", "vertexId", "iterationIndex");

CREATE INDEX "flow_run_vertex_results_defaul_componentId_status_createdAt_idx" ON public.flow_run_vertex_results_default USING btree ("componentId", status, "createdAt");

CREATE INDEX "flow_run_vertex_results_default_flowRunId_eventSeq_idx" ON public.flow_run_vertex_results_default USING btree ("flowRunId", "eventSeq");

CREATE INDEX "flow_run_vertex_results_default_organizationId_createdAt_idx" ON public.flow_run_vertex_results_default USING btree ("organizationId", "createdAt");

CREATE INDEX "flow_runs_default_executionTargetAgentId_idx" ON public.flow_runs_default USING btree ("executionTargetAgentId");

CREATE INDEX "flow_runs_default_flowVersionId_idx" ON public.flow_runs_default USING btree ("flowVersionId");

CREATE INDEX "flow_runs_default_organizationId_status_idx" ON public.flow_runs_default USING btree ("organizationId", status);

CREATE INDEX "flow_runs_default_parentFlowRunId_idx" ON public.flow_runs_default USING btree ("parentFlowRunId");

CREATE INDEX "flow_runs_default_status_heartbeatAt_idx" ON public.flow_runs_default USING btree (status, "heartbeatAt");

CREATE INDEX "flow_runs_default_status_enqueuedAt_idx" ON public.flow_runs_default USING btree (status, "enqueuedAt");

CREATE INDEX idx_flow_ephemeral_created ON public.flows USING btree ("isEphemeralTestRun", "createdDate");

CREATE INDEX idx_flows_name_trgm ON public.flows USING gin (name public.gin_trgm_ops);

CREATE INDEX idx_health_transition_at ON public.platform_health_transition USING btree (at_ts DESC);

CREATE INDEX idx_health_transition_entity_at ON public.platform_health_transition USING btree (entity_id, at_ts DESC);

CREATE INDEX idx_imp_elev_session_requested ON public.impersonation_elevations USING btree ("sessionId", "requestedAt" DESC);

CREATE UNIQUE INDEX idx_imp_session_admin_active ON public.impersonation_sessions USING btree ("adminUserId") WHERE ("endedAt" IS NULL);

CREATE INDEX idx_imp_session_admin_started ON public.impersonation_sessions USING btree ("adminUserId", "startedAt" DESC);

CREATE INDEX idx_imp_session_target_org_started ON public.impersonation_sessions USING btree ("targetOrgId", "startedAt" DESC);

CREATE INDEX idx_orgs_external_id_trgm ON public.organizations USING gin ("externalOrgId" public.gin_trgm_ops);

CREATE INDEX idx_orgs_name_trgm ON public.organizations USING gin (name public.gin_trgm_ops);

CREATE INDEX idx_pel_actor_occurred_at ON public.platform_event_logs USING btree ("actorUserId", "occurredAt" DESC);

CREATE INDEX idx_pel_event_name_occurred_at ON public.platform_event_logs USING btree ("eventName", "occurredAt" DESC);

CREATE INDEX idx_pel_impersonation_session ON public.platform_event_logs USING btree ("impersonationSessionId") WHERE ("impersonationSessionId" IS NOT NULL);

CREATE INDEX idx_pel_occurred_at ON public.platform_event_logs USING btree ("occurredAt" DESC);

CREATE INDEX idx_pel_org_occurred_at ON public.platform_event_logs USING btree ("organizationId", "occurredAt" DESC);

CREATE INDEX idx_platform_audit_actor ON public.platform_audit_logs USING btree ("actorUserId", "createdAt" DESC);

CREATE INDEX idx_platform_audit_created_at ON public.platform_audit_logs USING btree ("createdAt" DESC);

CREATE INDEX idx_platform_audit_impersonation_session ON public.platform_audit_logs USING btree ("impersonationSessionId") WHERE ("impersonationSessionId" IS NOT NULL);

CREATE INDEX idx_platform_audit_target_org ON public.platform_audit_logs USING btree ("targetOrgId", "createdAt" DESC);

CREATE INDEX idx_users_email_trgm ON public.users USING gin ("emailOrUserName" public.gin_trgm_ops);

CREATE INDEX idx_users_full_name_trgm ON public.users USING gin (name public.gin_trgm_ops);

CREATE INDEX ix_agents_token_lookup ON public.agents USING btree ("tokenLookupKey") WHERE (status = 'ACTIVE'::public.agent_status_enum);

CREATE INDEX ix_flow_runs_org_enqueued ON ONLY public.flow_runs USING btree ("organizationId", "enqueuedAt" DESC);

CREATE INDEX ix_flow_runs_org_enqueued_flow_runs_default ON public.flow_runs_default USING btree ("organizationId", "enqueuedAt" DESC);

CREATE INDEX ix_flow_runs_org_flow_enqueued ON ONLY public.flow_runs USING btree ("organizationId", "flowId", "enqueuedAt" DESC);

CREATE INDEX ix_flow_runs_org_flow_enqueued_flow_runs_default ON public.flow_runs_default USING btree ("organizationId", "flowId", "enqueuedAt" DESC);

CREATE INDEX ix_flow_runs_org_flow_status_enqueued ON ONLY public.flow_runs USING btree ("organizationId", "flowId", status, "enqueuedAt" DESC);

CREATE INDEX ix_flow_runs_org_flow_status_enqueued_flow_runs_default ON public.flow_runs_default USING btree ("organizationId", "flowId", status, "enqueuedAt" DESC);

CREATE INDEX ix_flow_runs_org_flow_status_finished ON ONLY public.flow_runs USING btree ("organizationId", "flowId", status, "finishedAt" DESC);

CREATE INDEX ix_flow_runs_org_flow_status_finished_flow_runs_default ON public.flow_runs_default USING btree ("organizationId", "flowId", status, "finishedAt" DESC);

CREATE INDEX ix_pro_service_quotes_flow_id ON public.pro_service_quotes USING btree ("flowId");

CREATE INDEX ix_pro_service_quotes_org_status_created ON public.pro_service_quotes USING btree ("organizationId", status, "createdAt");

CREATE INDEX ix_pro_service_quotes_status_created ON public.pro_service_quotes USING btree (status, "createdAt");

CREATE INDEX run_artifact_expires_idx ON ONLY public.run_artifact USING btree ("expiresAt") WHERE ("expiresAt" IS NOT NULL);

CREATE INDEX "run_artifact_default_expiresAt_idx" ON public.run_artifact_default USING btree ("expiresAt") WHERE ("expiresAt" IS NOT NULL);

CREATE INDEX "run_artifact_default_flowRunId_idx" ON public.run_artifact_default USING btree ("flowRunId");

CREATE INDEX run_artifact_org_created_idx ON ONLY public.run_artifact USING btree ("organizationId", "createdAt");

CREATE INDEX "run_artifact_default_organizationId_createdAt_idx" ON public.run_artifact_default USING btree ("organizationId", "createdAt");

CREATE INDEX run_artifact_org_run_idx ON ONLY public.run_artifact USING btree ("organizationId", "flowRunId");

CREATE INDEX "run_artifact_default_organizationId_flowRunId_idx" ON public.run_artifact_default USING btree ("organizationId", "flowRunId");

CREATE INDEX "run_artifact_default_organizationId_idx" ON public.run_artifact_default USING btree ("organizationId");

CREATE UNIQUE INDEX uq_category_name_lower ON public.categories USING btree (lower((name)::text));

CREATE UNIQUE INDEX uq_template_name_per_scope ON public.templates USING btree (COALESCE("organizationId", '00000000-0000-0000-0000-000000000000'::uuid), lower((name)::text));

CREATE UNIQUE INDEX ux_triggers_flow_vertex_live ON public.triggers USING btree ("flowId", "vertexId") WHERE ("deletedDate" IS NULL);

ALTER INDEX public.idx_flow_run_vertex_result_run_vertex_iter ATTACH PARTITION public."flow_run_vertex_results_defau_flowRunId_vertexId_iterationI_idx";

ALTER INDEX public."IDX_flow_run_vertex_results_componentId_status_createdAt" ATTACH PARTITION public."flow_run_vertex_results_defaul_componentId_status_createdAt_idx";

ALTER INDEX public."IDX_flow_run_vertex_results_flowRunId_eventSeq" ATTACH PARTITION public."flow_run_vertex_results_default_flowRunId_eventSeq_idx";

ALTER INDEX public."IDX_flow_run_vertex_results_organizationId_createdAt" ATTACH PARTITION public."flow_run_vertex_results_default_organizationId_createdAt_idx";

ALTER INDEX public."PK_flow_run_vertex_results" ATTACH PARTITION public.flow_run_vertex_results_default_pkey;

ALTER INDEX public."IDX_flow_runs_executionTargetAgentId" ATTACH PARTITION public."flow_runs_default_executionTargetAgentId_idx";

ALTER INDEX public."IDX_flow_runs_flowVersionId" ATTACH PARTITION public."flow_runs_default_flowVersionId_idx";

ALTER INDEX public."IDX_flow_runs_org_status" ATTACH PARTITION public."flow_runs_default_organizationId_status_idx";

ALTER INDEX public."IDX_flow_runs_parentFlowRunId" ATTACH PARTITION public."flow_runs_default_parentFlowRunId_idx";

ALTER INDEX public."PK_flow_runs" ATTACH PARTITION public.flow_runs_default_pkey;

ALTER INDEX public."IDX_flow_runs_status_heartbeat" ATTACH PARTITION public."flow_runs_default_status_heartbeatAt_idx";

ALTER INDEX public."IDX_flow_runs_status_enqueued" ATTACH PARTITION public."flow_runs_default_status_enqueuedAt_idx";

ALTER INDEX public.ix_flow_runs_org_enqueued ATTACH PARTITION public.ix_flow_runs_org_enqueued_flow_runs_default;

ALTER INDEX public.ix_flow_runs_org_flow_enqueued ATTACH PARTITION public.ix_flow_runs_org_flow_enqueued_flow_runs_default;

ALTER INDEX public.ix_flow_runs_org_flow_status_enqueued ATTACH PARTITION public.ix_flow_runs_org_flow_status_enqueued_flow_runs_default;

ALTER INDEX public.ix_flow_runs_org_flow_status_finished ATTACH PARTITION public.ix_flow_runs_org_flow_status_finished_flow_runs_default;

ALTER INDEX public.run_artifact_expires_idx ATTACH PARTITION public."run_artifact_default_expiresAt_idx";

ALTER INDEX public."IDX_run_artifact_flowRunId" ATTACH PARTITION public."run_artifact_default_flowRunId_idx";

ALTER INDEX public.run_artifact_org_created_idx ATTACH PARTITION public."run_artifact_default_organizationId_createdAt_idx";

ALTER INDEX public.run_artifact_org_run_idx ATTACH PARTITION public."run_artifact_default_organizationId_flowRunId_idx";

ALTER INDEX public."IDX_run_artifact_organizationId" ATTACH PARTITION public."run_artifact_default_organizationId_idx";

ALTER INDEX public."PK_run_artifact" ATTACH PARTITION public.run_artifact_default_pkey;

ALTER TABLE ONLY public.alerts
    ADD CONSTRAINT "FK_04b600555b80cc0e0fe7bc600fb" FOREIGN KEY ("modifiedByUserId") REFERENCES public.users("userId");

ALTER TABLE ONLY public.flow_versions
    ADD CONSTRAINT "FK_05e1926efd734e5a19efda7680e" FOREIGN KEY ("organizationId") REFERENCES public.organizations("organizationId");

ALTER TABLE ONLY public.role_permissions
    ADD CONSTRAINT "FK_06792d0c62ce6b0203c03643cdd" FOREIGN KEY ("permissionId") REFERENCES public.permissions("permissionId");

ALTER TABLE ONLY public.permissions
    ADD CONSTRAINT "FK_09291699e047494cb6fbf49a32f" FOREIGN KEY ("modifiedByUserId") REFERENCES public.users("userId");

ALTER TABLE ONLY public.triggers
    ADD CONSTRAINT "FK_097c4d773aac55420d88514adc6" FOREIGN KEY ("flowId") REFERENCES public.flows("flowId") ON DELETE CASCADE;

ALTER TABLE ONLY public.alerts
    ADD CONSTRAINT "FK_0ad7872b981608d20138a28d5bc" FOREIGN KEY ("relatedAlertId") REFERENCES public.alerts("alertId") ON DELETE SET NULL;

ALTER TABLE ONLY public.triggers
    ADD CONSTRAINT "FK_12616e476e7ec3606958c9428e6" FOREIGN KEY ("modifiedByUserId") REFERENCES public.users("userId");

ALTER TABLE ONLY public.flow_secret_bindings
    ADD CONSTRAINT "FK_14fd238fb8fd758e4022a48669a" FOREIGN KEY ("organizationId") REFERENCES public.organizations("organizationId");

ALTER TABLE ONLY public.template_categories
    ADD CONSTRAINT "FK_1b476c1771d0790044cf7e6e887" FOREIGN KEY ("templateId") REFERENCES public.templates("templateId") ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public.templates
    ADD CONSTRAINT "FK_1b7c8e48218dfe6fce78ea8ebe1" FOREIGN KEY ("organizationId") REFERENCES public.organizations("organizationId") ON DELETE CASCADE;

ALTER TABLE ONLY public.connector_instances
    ADD CONSTRAINT "FK_1c2642fd7d64c0f3b7d98abcaba" FOREIGN KEY ("connectorId") REFERENCES public.connectors("connectorId") ON DELETE RESTRICT;

ALTER TABLE ONLY public.secret_access_logs
    ADD CONSTRAINT "FK_1d3f67f96b101114b6ea987a579" FOREIGN KEY ("organizationId") REFERENCES public.organizations("organizationId");

ALTER TABLE ONLY public.organization_vaults
    ADD CONSTRAINT "FK_1f6bae8ed5c9ca9a6056a901f29" FOREIGN KEY ("organizationId") REFERENCES public.organizations("organizationId");

ALTER TABLE ONLY public.template_categories
    ADD CONSTRAINT "FK_20d6685d839579526051c07feae" FOREIGN KEY ("categoryId") REFERENCES public.categories("categoryId") ON UPDATE CASCADE ON DELETE CASCADE;

ALTER TABLE ONLY public.role_permissions
    ADD CONSTRAINT "FK_23e8af25130fddb469f413e3c2c" FOREIGN KEY ("modifiedByUserId") REFERENCES public.users("userId");

ALTER TABLE ONLY public.flows
    ADD CONSTRAINT "FK_24db7e8888b87166710006c50a2" FOREIGN KEY ("lockedByUserId") REFERENCES public.users("userId") ON DELETE SET NULL;

ALTER TABLE ONLY public.assist_org_configs
    ADD CONSTRAINT "FK_2d539fe24a1f1591ee8e565c620" FOREIGN KEY ("organizationId") REFERENCES public.organizations("organizationId") ON DELETE CASCADE;

ALTER TABLE ONLY public.organizations
    ADD CONSTRAINT "FK_2fba6a71f3e78aa6896e0163d29" FOREIGN KEY ("modifiedByUserId") REFERENCES public.users("userId");

ALTER TABLE ONLY public.refresh_token_sessions
    ADD CONSTRAINT "FK_3884569cc2942cd3995dcb924a8" FOREIGN KEY ("modifiedByUserId") REFERENCES public.users("userId");

ALTER TABLE ONLY public.role_memberships
    ADD CONSTRAINT "FK_40374809de774057e10ee6cd962" FOREIGN KEY ("modifiedByUserId") REFERENCES public.users("userId");

ALTER TABLE ONLY public.flows
    ADD CONSTRAINT "FK_462c60f70cd2b3deff46b6bff20" FOREIGN KEY ("draftVersionId") REFERENCES public.flow_versions("flowVersionId") ON DELETE SET NULL;

ALTER TABLE ONLY public.webhook_deliveries
    ADD CONSTRAINT "FK_4d644409e233784b1759ff9cde7" FOREIGN KEY ("triggerId") REFERENCES public.triggers("triggerId") ON DELETE SET NULL;

ALTER TABLE ONLY public.alerts
    ADD CONSTRAINT "FK_5259a93699bf6b47307fbb2f04e" FOREIGN KEY ("organizationId") REFERENCES public.organizations("organizationId") ON DELETE CASCADE;

ALTER TABLE ONLY public.connector_instances
    ADD CONSTRAINT "FK_58113c128efd87b820937c17cd7" FOREIGN KEY ("modifiedByUserId") REFERENCES public.users("userId");

ALTER TABLE ONLY public.role_memberships
    ADD CONSTRAINT "FK_5ac5ee41df3bc041e8adaacba5f" FOREIGN KEY ("roleId") REFERENCES public.roles("roleId");

ALTER TABLE ONLY public.secret_refs
    ADD CONSTRAINT "FK_5f48f5b3b63e54426096251c8b6" FOREIGN KEY ("modifiedByUserId") REFERENCES public.users("userId");

ALTER TABLE ONLY public.triggers
    ADD CONSTRAINT "FK_80741fe185f9aa1e8c457f221f6" FOREIGN KEY ("organizationId") REFERENCES public.organizations("organizationId");

ALTER TABLE ONLY public.webhook_deliveries
    ADD CONSTRAINT "FK_846d97c6f54492dd89794a75422" FOREIGN KEY ("flowId") REFERENCES public.flows("flowId") ON DELETE SET NULL;

ALTER TABLE ONLY public.flows
    ADD CONSTRAINT "FK_8506ca6b9fa9a493cd45c397f6a" FOREIGN KEY ("organizationId") REFERENCES public.organizations("organizationId");

ALTER TABLE ONLY public.alerts
    ADD CONSTRAINT "FK_8c44224612ccada6908363d529e" FOREIGN KEY ("ackBy") REFERENCES public.users("userId") ON DELETE SET NULL;

ALTER TABLE ONLY public.flow_versions
    ADD CONSTRAINT "FK_94fc26fc94a4f8b96f09bb0b79e" FOREIGN KEY ("createdByUserId") REFERENCES public.users("userId");

ALTER TABLE ONLY public.flow_secret_bindings
    ADD CONSTRAINT "FK_9ae5332d3b8aed7692e67abace5" FOREIGN KEY ("modifiedByUserId") REFERENCES public.users("userId");

ALTER TABLE ONLY public.flow_secret_bindings
    ADD CONSTRAINT "FK_9d1b45e10ec457910a09fe92220" FOREIGN KEY ("secretRefId") REFERENCES public.secret_refs("secretRefId") ON DELETE RESTRICT;

ALTER TABLE ONLY public.flows
    ADD CONSTRAINT "FK_a00cc4dd354624a335a77071363" FOREIGN KEY ("publishedVersionId") REFERENCES public.flow_versions("flowVersionId") ON DELETE SET NULL;

ALTER TABLE ONLY public.secret_refs
    ADD CONSTRAINT "FK_a1dbe370ab2edff6b503dc5e4c9" FOREIGN KEY ("organizationId") REFERENCES public.organizations("organizationId");

ALTER TABLE ONLY public.flows
    ADD CONSTRAINT "FK_a5a28de3e49e50911669132a753" FOREIGN KEY ("modifiedByUserId") REFERENCES public.users("userId");

ALTER TABLE ONLY public.webhook_deliveries
    ADD CONSTRAINT "FK_a6dfaef0dc9687415d6b4648bd4" FOREIGN KEY ("organizationId") REFERENCES public.organizations("organizationId");

ALTER TABLE ONLY public.agents
    ADD CONSTRAINT "FK_agents_org" FOREIGN KEY ("organizationId") REFERENCES public.organizations("organizationId") ON DELETE CASCADE;

ALTER TABLE ONLY public.role_permissions
    ADD CONSTRAINT "FK_b4599f8b8f548d35850afa2d12c" FOREIGN KEY ("roleId") REFERENCES public.roles("roleId");

ALTER TABLE ONLY public.flow_versions
    ADD CONSTRAINT "FK_b4dde3b2486650dce00bf12f33e" FOREIGN KEY ("flowId") REFERENCES public.flows("flowId") ON DELETE CASCADE;

ALTER TABLE ONLY public.connector_instances
    ADD CONSTRAINT "FK_b633f6ed4d2699ffd1ad8789d5b" FOREIGN KEY ("organizationId") REFERENCES public.organizations("organizationId");

ALTER TABLE ONLY public.role_memberships
    ADD CONSTRAINT "FK_b6d85c13d9b27cb9e2e9a2a7da5" FOREIGN KEY ("userId") REFERENCES public.users("userId");

ALTER TABLE ONLY public.role_memberships
    ADD CONSTRAINT "FK_ba5dd4a050c5a60c2fa718d2227" FOREIGN KEY ("organizationId") REFERENCES public.organizations("organizationId");

ALTER TABLE ONLY public.roles
    ADD CONSTRAINT "FK_c2dfd57bf4046ee8af6e6a92a4b" FOREIGN KEY ("modifiedByUserId") REFERENCES public.users("userId");

ALTER TABLE ONLY public.assist_messages
    ADD CONSTRAINT "FK_c4cd7ac3ef722ff594e88171ab3" FOREIGN KEY ("conversationId") REFERENCES public.assist_conversations(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.assist_org_configs
    ADD CONSTRAINT "FK_cb4b52a1a4e7c66f56a08838483" FOREIGN KEY ("modifiedByUserId") REFERENCES public.users("userId");

ALTER TABLE ONLY public.connector_instance_usages
    ADD CONSTRAINT "FK_connector_instance_usages_flow" FOREIGN KEY ("flowId") REFERENCES public.flows("flowId") ON DELETE CASCADE;

ALTER TABLE ONLY public.connector_instance_usages
    ADD CONSTRAINT "FK_connector_instance_usages_flowVersion" FOREIGN KEY ("flowVersionId") REFERENCES public.flow_versions("flowVersionId") ON DELETE CASCADE;

ALTER TABLE ONLY public.connector_instance_usages
    ADD CONSTRAINT "FK_connector_instance_usages_instance" FOREIGN KEY ("connectorInstanceId") REFERENCES public.connector_instances("connectorInstanceId") ON DELETE RESTRICT;

ALTER TABLE ONLY public.connector_instance_usages
    ADD CONSTRAINT "FK_connector_instance_usages_modifiedBy" FOREIGN KEY ("modifiedByUserId") REFERENCES public.users("userId");

ALTER TABLE ONLY public.connector_instance_usages
    ADD CONSTRAINT "FK_connector_instance_usages_org" FOREIGN KEY ("organizationId") REFERENCES public.organizations("organizationId");

ALTER TABLE ONLY public.connector_rate_limits
    ADD CONSTRAINT "FK_crl_connector" FOREIGN KEY ("connectorId") REFERENCES public.connectors("connectorId") ON DELETE CASCADE;

ALTER TABLE ONLY public.users
    ADD CONSTRAINT "FK_d0a7a2958f69cca6fb84143f7a8" FOREIGN KEY ("modifiedByUserId") REFERENCES public.users("userId");

ALTER TABLE ONLY public.connectors
    ADD CONSTRAINT "FK_d2200a828cc6fe36ae7ea0b43ce" FOREIGN KEY ("modifiedByUserId") REFERENCES public.users("userId");

ALTER TABLE ONLY public.connector_instances
    ADD CONSTRAINT "FK_d2b79462da9d63c0aa25e943800" FOREIGN KEY ("secretRefId") REFERENCES public.secret_refs("secretRefId") ON DELETE RESTRICT;

ALTER TABLE ONLY public.org_vault_recovery_shares
    ADD CONSTRAINT "FK_d2d82230c93da52e496862ead69" FOREIGN KEY ("organizationId") REFERENCES public.organizations("organizationId");

ALTER TABLE ONLY public.assist_platform_configs
    ADD CONSTRAINT "FK_d908c8ba95a1793daa679ebb80b" FOREIGN KEY ("modifiedByUserId") REFERENCES public.users("userId");

ALTER TABLE ONLY public.flow_versions
    ADD CONSTRAINT "FK_dbcd1206d4b34589be1837a0ddd" FOREIGN KEY ("modifiedByUserId") REFERENCES public.users("userId");

ALTER TABLE ONLY public.flow_secret_bindings
    ADD CONSTRAINT "FK_eb3371cf94efe49703fc4336969" FOREIGN KEY ("flowId") REFERENCES public.flows("flowId") ON DELETE CASCADE;

ALTER TABLE ONLY public.flows
    ADD CONSTRAINT "FK_f221fe8206fd323ccf7d2d30aae" FOREIGN KEY ("basedOnTemplateId") REFERENCES public.templates("templateId") ON DELETE SET NULL;

ALTER TABLE ONLY public.triggers
    ADD CONSTRAINT "FK_f2cb38b174bed1731b853db08c3" FOREIGN KEY ("signingSecretRefId") REFERENCES public.secret_refs("secretRefId") ON DELETE RESTRICT;

ALTER TABLE ONLY public.refresh_token_sessions
    ADD CONSTRAINT "FK_fb3edf28ac26b2b9fbb123d0dae" FOREIGN KEY ("userId") REFERENCES public.users("userId") ON DELETE CASCADE;

ALTER TABLE ONLY public.flow_dependency_edges
    ADD CONSTRAINT "FK_flow_dependency_edges_org" FOREIGN KEY ("organizationId") REFERENCES public.organizations("organizationId") ON DELETE CASCADE;

ALTER TABLE public.flow_run_vertex_results
    ADD CONSTRAINT "FK_flow_run_vertex_results_org" FOREIGN KEY ("organizationId") REFERENCES public.organizations("organizationId") ON DELETE CASCADE;

ALTER TABLE public.flow_runs
    ADD CONSTRAINT "FK_flow_runs_actor_user" FOREIGN KEY ("actorUserId") REFERENCES public.users("userId") ON DELETE SET NULL;

ALTER TABLE public.flow_runs
    ADD CONSTRAINT "FK_flow_runs_flow" FOREIGN KEY ("flowId") REFERENCES public.flows("flowId") ON DELETE CASCADE;

ALTER TABLE public.flow_runs
    ADD CONSTRAINT "FK_flow_runs_flowVersionId" FOREIGN KEY ("flowVersionId") REFERENCES public.flow_versions("flowVersionId") ON DELETE SET NULL;

ALTER TABLE public.flow_runs
    ADD CONSTRAINT "FK_flow_runs_org" FOREIGN KEY ("organizationId") REFERENCES public.organizations("organizationId") ON DELETE CASCADE;

ALTER TABLE public.flow_runs
    ADD CONSTRAINT "FK_flow_runs_trigger" FOREIGN KEY ("triggerId") REFERENCES public.triggers("triggerId") ON DELETE SET NULL;

ALTER TABLE ONLY public.flows
    ADD CONSTRAINT "FK_flows_agent" FOREIGN KEY ("executionTargetAgentId") REFERENCES public.agents("agentId") ON DELETE RESTRICT;

ALTER TABLE ONLY public.flows
    ADD CONSTRAINT "FK_flows_deletedByUserId" FOREIGN KEY ("deletedByUserId") REFERENCES public.users("userId") ON DELETE SET NULL;

ALTER TABLE public.run_artifact
    ADD CONSTRAINT "FK_run_artifact_org" FOREIGN KEY ("organizationId") REFERENCES public.organizations("organizationId") ON DELETE CASCADE;

ALTER TABLE ONLY public.token_webhook_configs
    ADD CONSTRAINT "FK_token_webhook_configs_organization" FOREIGN KEY ("organizationId") REFERENCES public.organizations("organizationId") ON DELETE CASCADE;

ALTER TABLE ONLY public.trigger_poll_cursors
    ADD CONSTRAINT "FK_trigger_poll_cursors_organizationId" FOREIGN KEY ("organizationId") REFERENCES public.organizations("organizationId") ON DELETE CASCADE;

ALTER TABLE ONLY public.trigger_poll_cursors
    ADD CONSTRAINT "FK_trigger_poll_cursors_triggerId" FOREIGN KEY ("triggerId") REFERENCES public.triggers("triggerId") ON DELETE CASCADE;

ALTER TABLE ONLY public.triggers
    ADD CONSTRAINT "FK_triggers_polling_secret_ref" FOREIGN KEY ("pollingSecretRefId") REFERENCES public.secret_refs("secretRefId") ON DELETE SET NULL;

ALTER TABLE ONLY public.component_integration_minutes
    ADD CONSTRAINT fk_component_integration_minutes_user FOREIGN KEY ("updatedByUserId") REFERENCES public.users("userId") ON DELETE SET NULL;

ALTER TABLE ONLY public.org_pro_service_configs
    ADD CONSTRAINT fk_org_pro_service_configs_org FOREIGN KEY ("organizationId") REFERENCES public.organizations("organizationId") ON DELETE CASCADE;

ALTER TABLE ONLY public.pro_service_quote_settings
    ADD CONSTRAINT fk_pro_service_quote_settings_user FOREIGN KEY ("updatedByUserId") REFERENCES public.users("userId") ON DELETE SET NULL;

ALTER TABLE ONLY public.pro_service_quotes
    ADD CONSTRAINT fk_pro_service_quotes_admin FOREIGN KEY ("assignedAdminUserId") REFERENCES public.users("userId") ON DELETE SET NULL;

ALTER TABLE ONLY public.pro_service_quotes
    ADD CONSTRAINT fk_pro_service_quotes_closed FOREIGN KEY ("closedByUserId") REFERENCES public.users("userId") ON DELETE SET NULL;

ALTER TABLE ONLY public.pro_service_quotes
    ADD CONSTRAINT fk_pro_service_quotes_flow FOREIGN KEY ("flowId") REFERENCES public.flows("flowId") ON DELETE SET NULL;

ALTER TABLE ONLY public.pro_service_quotes
    ADD CONSTRAINT fk_pro_service_quotes_org FOREIGN KEY ("organizationId") REFERENCES public.organizations("organizationId") ON DELETE CASCADE;

ALTER TABLE ONLY public.pro_service_quotes
    ADD CONSTRAINT fk_pro_service_quotes_req FOREIGN KEY ("requesterUserId") REFERENCES public.users("userId") ON DELETE RESTRICT;

ALTER TABLE ONLY public.flows
    ADD CONSTRAINT flows_webhook_secret_ref_id_fkey FOREIGN KEY ("webhookSecretRefId") REFERENCES public.secret_refs("secretRefId") ON DELETE SET NULL;

ALTER TABLE ONLY public.impersonation_elevations
    ADD CONSTRAINT "impersonation_elevations_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES public.impersonation_sessions(id) ON DELETE CASCADE;`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`-- Revert InitialSchema: drop all baseline objects (TypeORM owns the migrations table).
DROP TABLE IF EXISTS public."agents" CASCADE;
DROP TABLE IF EXISTS public."alerts" CASCADE;
DROP TABLE IF EXISTS public."assist_conversations" CASCADE;
DROP TABLE IF EXISTS public."assist_messages" CASCADE;
DROP TABLE IF EXISTS public."assist_org_configs" CASCADE;
DROP TABLE IF EXISTS public."assist_platform_configs" CASCADE;
DROP TABLE IF EXISTS public."categories" CASCADE;
DROP TABLE IF EXISTS public."component_ai_metadata" CASCADE;
DROP TABLE IF EXISTS public."component_integration_minutes" CASCADE;
DROP TABLE IF EXISTS public."connector_instance_usages" CASCADE;
DROP TABLE IF EXISTS public."connector_instances" CASCADE;
DROP TABLE IF EXISTS public."connector_rate_limits" CASCADE;
DROP TABLE IF EXISTS public."connectors" CASCADE;
DROP TABLE IF EXISTS public."flow_dependency_edges" CASCADE;
DROP TABLE IF EXISTS public."flow_run_vertex_results" CASCADE;
DROP TABLE IF EXISTS public."flow_runs" CASCADE;
DROP TABLE IF EXISTS public."flow_secret_bindings" CASCADE;
DROP TABLE IF EXISTS public."flow_versions" CASCADE;
DROP TABLE IF EXISTS public."flows" CASCADE;
DROP TABLE IF EXISTS public."impersonation_elevations" CASCADE;
DROP TABLE IF EXISTS public."impersonation_sessions" CASCADE;
DROP TABLE IF EXISTS public."org_pro_service_configs" CASCADE;
DROP TABLE IF EXISTS public."org_vault_recovery_shares" CASCADE;
DROP TABLE IF EXISTS public."organization_vaults" CASCADE;
DROP TABLE IF EXISTS public."organizations" CASCADE;
DROP TABLE IF EXISTS public."permissions" CASCADE;
DROP TABLE IF EXISTS public."platform_audit_logs" CASCADE;
DROP TABLE IF EXISTS public."platform_event_logs" CASCADE;
DROP TABLE IF EXISTS public."platform_health_transition" CASCADE;
DROP TABLE IF EXISTS public."platform_settings" CASCADE;
DROP TABLE IF EXISTS public."pro_service_quote_settings" CASCADE;
DROP TABLE IF EXISTS public."pro_service_quotes" CASCADE;
DROP TABLE IF EXISTS public."refresh_token_sessions" CASCADE;
DROP TABLE IF EXISTS public."role_memberships" CASCADE;
DROP TABLE IF EXISTS public."role_permissions" CASCADE;
DROP TABLE IF EXISTS public."roles" CASCADE;
DROP TABLE IF EXISTS public."run_artifact" CASCADE;
DROP TABLE IF EXISTS public."runners" CASCADE;
DROP TABLE IF EXISTS public."secret_access_logs" CASCADE;
DROP TABLE IF EXISTS public."secret_refs" CASCADE;
DROP TABLE IF EXISTS public."template_categories" CASCADE;
DROP TABLE IF EXISTS public."templates" CASCADE;
DROP TABLE IF EXISTS public."token_webhook_configs" CASCADE;
DROP TABLE IF EXISTS public."trigger_poll_cursors" CASCADE;
DROP TABLE IF EXISTS public."triggers" CASCADE;
DROP TABLE IF EXISTS public."users" CASCADE;
DROP TABLE IF EXISTS public."webhook_deliveries" CASCADE;
DROP TYPE IF EXISTS public."agent_status_enum" CASCADE;
DROP TYPE IF EXISTS public."alerts_kind_enum" CASCADE;
DROP TYPE IF EXISTS public."alerts_severity_enum" CASCADE;
DROP TYPE IF EXISTS public."alerts_source_enum" CASCADE;
DROP TYPE IF EXISTS public."assist_message_role" CASCADE;
DROP TYPE IF EXISTS public."assist_org_configs_provider_enum" CASCADE;
DROP TYPE IF EXISTS public."assist_platform_configs_provider_enum" CASCADE;
DROP TYPE IF EXISTS public."connector_instances_environment_enum" CASCADE;
DROP TYPE IF EXISTS public."connector_instances_lastteststatus_enum" CASCADE;
DROP TYPE IF EXISTS public."connectors_authtype_enum" CASCADE;
DROP TYPE IF EXISTS public."connectors_category_enum" CASCADE;
DROP TYPE IF EXISTS public."connectors_status_enum" CASCADE;
DROP TYPE IF EXISTS public."destination_kind_enum" CASCADE;
DROP TYPE IF EXISTS public."flow_dependency_edges_edgekind_enum" CASCADE;
DROP TYPE IF EXISTS public."flow_dependency_edges_sourcetype_enum" CASCADE;
DROP TYPE IF EXISTS public."flow_dependency_edges_targettype_enum" CASCADE;
DROP TYPE IF EXISTS public."flow_run_vertex_results_status_enum" CASCADE;
DROP TYPE IF EXISTS public."flow_runs_kind_enum" CASCADE;
DROP TYPE IF EXISTS public."flow_runs_prioritytier_enum" CASCADE;
DROP TYPE IF EXISTS public."flow_runs_status_enum" CASCADE;
DROP TYPE IF EXISTS public."flow_runs_triggeredby_enum" CASCADE;
DROP TYPE IF EXISTS public."org_vault_status_enum" CASCADE;
DROP TYPE IF EXISTS public."organizations_assistmode_enum" CASCADE;
DROP TYPE IF EXISTS public."organizations_runsprioritytier_enum" CASCADE;
DROP TYPE IF EXISTS public."permissions_permissionenum_enum" CASCADE;
DROP TYPE IF EXISTS public."quote_close_reason_enum" CASCADE;
DROP TYPE IF EXISTS public."quote_status_enum" CASCADE;
DROP TYPE IF EXISTS public."roles_roleenum_enum" CASCADE;
DROP TYPE IF EXISTS public."secret_access_logs_action_enum" CASCADE;
DROP TYPE IF EXISTS public."secret_access_logs_actortype_enum" CASCADE;
DROP TYPE IF EXISTS public."secret_access_logs_source_enum" CASCADE;
DROP TYPE IF EXISTS public."secret_ref_migration_state_enum" CASCADE;
DROP TYPE IF EXISTS public."secret_refs_kind_enum" CASCADE;
DROP TYPE IF EXISTS public."templates_scope_enum" CASCADE;
DROP TYPE IF EXISTS public."triggers_kind_enum" CASCADE;
DROP TYPE IF EXISTS public."webhook_deliveries_result_enum" CASCADE;
DROP EXTENSION IF EXISTS pg_trgm;
DROP EXTENSION IF EXISTS "uuid-ossp";`);
  }
}
