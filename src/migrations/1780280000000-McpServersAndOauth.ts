import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `mcp_servers` + the OAuth 2.1 authorization-server tables (spec C/D) —
 * program C task 3. `mcp_servers` is the resource-side row (a curated,
 * sluggable subset of an org's flows exposed as an MCP server); the five
 * `oauth_*` tables back the authorization_code + PKCE and client_credentials
 * grants against it. Schema mirrors `@kineticflux/shared-dto`'s `McpServer`
 * and `OAuth*` entities exactly.
 *
 * FK / org-scoping design: `oauth_clients` is the only table with real FK
 * constraints on `organizationId`/`mcpServerId`, and both are nullable
 * (DYNAMIC clients may be registered before any org/server association is
 * known). The four child tables (pending authorizations, authorization
 * codes, refresh tokens, consent grants) carry `organizationId` as a
 * NOT NULL plain column with NO FK — org integrity flows through the real
 * `mcpServerId`/`clientId`/`userId` FKs instead, matching the entities.
 */
export class McpServersAndOauth1780280000000 implements MigrationInterface {
  name = 'McpServersAndOauth1780280000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'mcp_server_mode_enum') THEN
      CREATE TYPE "public"."mcp_server_mode_enum" AS ENUM ('SELECTED','ALL_EXCEPT'); END IF; END $$;`);
    await q.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'oauth_client_kind_enum') THEN
      CREATE TYPE "public"."oauth_client_kind_enum" AS ENUM ('DYNAMIC','CONFIDENTIAL'); END IF; END $$;`);

    // mcp_servers
    await q.query(`CREATE TABLE IF NOT EXISTS "mcp_servers" (
      "mcpServerId" uuid PRIMARY KEY DEFAULT uuidv7(),
      "organizationId" uuid NOT NULL REFERENCES "organizations"("organizationId") ON DELETE CASCADE,
      "name" character varying(120) NOT NULL,
      "slug" character varying(64) NOT NULL,
      "description" text,
      "mode" "public"."mcp_server_mode_enum" NOT NULL DEFAULT 'SELECTED',
      "syncTimeoutMs" integer NOT NULL DEFAULT 30000,
      "isEnabled" boolean NOT NULL DEFAULT true,
      "createdBy" uuid NOT NULL,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      "updatedAt" timestamptz NOT NULL DEFAULT now()
    )`);
    await q.query(`CREATE UNIQUE INDEX IF NOT EXISTS "uq_mcp_servers_org_slug" ON "mcp_servers" ("organizationId","slug")`);

    // oauth_clients
    await q.query(`CREATE TABLE IF NOT EXISTS "oauth_clients" (
      "clientId" character varying(80) PRIMARY KEY,
      "clientSecretHash" text,
      "clientSecretExpiresAt" timestamptz,
      "clientName" character varying(255) NOT NULL,
      "redirectUris" jsonb NOT NULL,
      "grantTypes" jsonb NOT NULL,
      "tokenEndpointAuthMethod" character varying(40) NOT NULL,
      "scope" character varying(255) NOT NULL DEFAULT 'mcp',
      "kind" "public"."oauth_client_kind_enum" NOT NULL,
      "organizationId" uuid REFERENCES "organizations"("organizationId") ON DELETE CASCADE,
      "mcpServerId" uuid REFERENCES "mcp_servers"("mcpServerId") ON DELETE CASCADE,
      "createdBy" uuid,
      "lastUsedAt" timestamptz,
      "disabledAt" timestamptz,
      "createdAt" timestamptz NOT NULL DEFAULT now()
    )`);
    await q.query(`CREATE INDEX IF NOT EXISTS "ix_oauth_clients_mcp_server" ON "oauth_clients" ("mcpServerId")`);

    // oauth_pending_authorizations
    await q.query(`CREATE TABLE IF NOT EXISTS "oauth_pending_authorizations" (
      "pendingAuthorizationId" uuid PRIMARY KEY DEFAULT uuidv7(),
      "ticketSha256" character varying(64) NOT NULL,
      "clientId" character varying(80) NOT NULL REFERENCES "oauth_clients"("clientId") ON DELETE CASCADE,
      "codeChallenge" character varying(128) NOT NULL,
      "redirectUri" text NOT NULL,
      "scopes" jsonb NOT NULL,
      "resource" text NOT NULL,
      "state" text,
      "organizationId" uuid NOT NULL,
      "mcpServerId" uuid NOT NULL REFERENCES "mcp_servers"("mcpServerId") ON DELETE CASCADE,
      "expiresAt" timestamptz NOT NULL,
      "consumedAt" timestamptz,
      "createdAt" timestamptz NOT NULL DEFAULT now()
    )`);
    await q.query(`CREATE UNIQUE INDEX IF NOT EXISTS "uq_oauth_pending_authorizations_ticket_sha256" ON "oauth_pending_authorizations" ("ticketSha256")`);
    await q.query(`CREATE INDEX IF NOT EXISTS "ix_oauth_pending_authorizations_expires_at" ON "oauth_pending_authorizations" ("expiresAt")`);

    // oauth_authorization_codes
    await q.query(`CREATE TABLE IF NOT EXISTS "oauth_authorization_codes" (
      "authorizationCodeId" uuid PRIMARY KEY DEFAULT uuidv7(),
      "codeSha256" character varying(64) NOT NULL,
      "clientId" character varying(80) NOT NULL REFERENCES "oauth_clients"("clientId") ON DELETE CASCADE,
      "userId" uuid NOT NULL REFERENCES "users"("userId") ON DELETE CASCADE,
      "organizationId" uuid NOT NULL,
      "mcpServerId" uuid NOT NULL REFERENCES "mcp_servers"("mcpServerId") ON DELETE CASCADE,
      "codeChallenge" character varying(128) NOT NULL,
      "redirectUri" text NOT NULL,
      "scopes" jsonb NOT NULL,
      "resource" text NOT NULL,
      "expiresAt" timestamptz NOT NULL,
      "createdAt" timestamptz NOT NULL DEFAULT now()
    )`);
    await q.query(`CREATE UNIQUE INDEX IF NOT EXISTS "uq_oauth_authorization_codes_code_sha256" ON "oauth_authorization_codes" ("codeSha256")`);
    await q.query(`CREATE INDEX IF NOT EXISTS "ix_oauth_authorization_codes_expires_at" ON "oauth_authorization_codes" ("expiresAt")`);

    // oauth_refresh_tokens
    await q.query(`CREATE TABLE IF NOT EXISTS "oauth_refresh_tokens" (
      "refreshTokenId" uuid PRIMARY KEY DEFAULT uuidv7(),
      "tokenSha256" character varying(64) NOT NULL,
      "clientId" character varying(80) NOT NULL REFERENCES "oauth_clients"("clientId") ON DELETE CASCADE,
      "userId" uuid NOT NULL REFERENCES "users"("userId") ON DELETE CASCADE,
      "organizationId" uuid NOT NULL,
      "mcpServerId" uuid NOT NULL REFERENCES "mcp_servers"("mcpServerId") ON DELETE CASCADE,
      "scopes" jsonb NOT NULL,
      "resource" text NOT NULL,
      "expiresAt" timestamptz NOT NULL,
      "rotatedFromSha256" character varying(64),
      "createdAt" timestamptz NOT NULL DEFAULT now()
    )`);
    await q.query(`CREATE UNIQUE INDEX IF NOT EXISTS "uq_oauth_refresh_tokens_token_sha256" ON "oauth_refresh_tokens" ("tokenSha256")`);
    await q.query(`CREATE INDEX IF NOT EXISTS "ix_oauth_refresh_tokens_expires_at" ON "oauth_refresh_tokens" ("expiresAt")`);

    // oauth_consent_grants
    await q.query(`CREATE TABLE IF NOT EXISTS "oauth_consent_grants" (
      "consentGrantId" uuid PRIMARY KEY DEFAULT uuidv7(),
      "userId" uuid NOT NULL REFERENCES "users"("userId") ON DELETE CASCADE,
      "clientId" character varying(80) NOT NULL REFERENCES "oauth_clients"("clientId") ON DELETE CASCADE,
      "mcpServerId" uuid NOT NULL REFERENCES "mcp_servers"("mcpServerId") ON DELETE CASCADE,
      "organizationId" uuid NOT NULL,
      "scopes" jsonb NOT NULL,
      "grantedAt" timestamptz NOT NULL,
      "revokedAt" timestamptz,
      "createdAt" timestamptz NOT NULL DEFAULT now()
    )`);
    await q.query(`CREATE UNIQUE INDEX IF NOT EXISTS "uq_oauth_consent_grants_user_client_server" ON "oauth_consent_grants" ("userId","clientId","mcpServerId")`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "oauth_consent_grants"`);
    await q.query(`DROP TABLE IF EXISTS "oauth_refresh_tokens"`);
    await q.query(`DROP TABLE IF EXISTS "oauth_authorization_codes"`);
    await q.query(`DROP TABLE IF EXISTS "oauth_pending_authorizations"`);
    await q.query(`DROP TABLE IF EXISTS "oauth_clients"`);
    await q.query(`DROP TABLE IF EXISTS "mcp_servers"`);
    await q.query(`DROP TYPE IF EXISTS "public"."oauth_client_kind_enum"`);
    await q.query(`DROP TYPE IF EXISTS "public"."mcp_server_mode_enum"`);
  }
}
