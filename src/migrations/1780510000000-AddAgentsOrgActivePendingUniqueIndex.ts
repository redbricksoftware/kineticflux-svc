import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * SVC-BUG-004: back the "one active/pending agent per org" invariant with a
 * DB-level constraint. AgentsService.create() previously enforced this with a
 * plain count() then save() — no transaction, lock, or DB constraint — so two
 * concurrent POST /organizations/:orgId/agents requests can both observe
 * count=0 and both INSERT, producing two live agents for one org (a pure
 * TOCTOU race).
 *
 * Step 1 (dedup): a partial unique index cannot be created if pre-existing
 * duplicate rows already violate it. Deterministically resolve any that
 * exist today: for each org, keep the newest ACTIVE/PENDING_REGISTRATION
 * agent (by createdDate, tie-broken by agentId — uuidv7 is itself
 * time-ordered so a tie is only realistically possible for rows created in
 * the same instant) and REVOKE the rest — mirroring
 * AgentsService.revoke()'s own update shape (status + clearing the
 * session/registration secrets) rather than deleting, since
 * Flow.executionTargetAgentId FKs the agents table ON DELETE RESTRICT: a
 * hard delete of a duplicate that any flow already pins to would fail the
 * migration outright. Revoking is also the semantically-correct choice —
 * these rows are exactly what an operator would get by manually revoking
 * the extra agent(s) themselves.
 *
 * Step 2: the partial unique index itself. AgentsService.create() (svc
 * commit landing alongside this migration) maps the resulting 23505 to the
 * SAME ConflictException("An agent already exists for this organization.
 * Revoke or delete it first.") its pre-check count() already throws for the
 * non-race case.
 *
 * CONCURRENTLY requires running outside a transaction (Postgres
 * restriction); TypeORM's `transaction = false` runs up() without
 * BEGIN/COMMIT, so the dedup UPDATE and the CREATE INDEX each auto-commit as
 * their own statement — matches the precedent in
 * WebhookDeliveryDedupUniqueIndex1780235885000.
 *
 * shared-dto follow-up (NOT done here — cross-repo, out of this svc-only
 * wave's scope): Agent entity (shared-dto/src/agents/agent.entity.ts) should
 * gain a matching `@Index('UQ_agents_org_active_pending', ['organizationId'],
 * { unique: true, where: `"status" IN ('ACTIVE', 'PENDING_REGISTRATION')` })`
 * decorator so entity metadata stays in sync with this physical index
 * (precedent: secretRef.entity.ts's UQ_secret_refs_org_name). Until that
 * lands, this is DB-truth-only — same documented, accepted gap as
 * flowRun.entity.ts's ix_flow_runs_org_enqueued note.
 */
export class AddAgentsOrgActivePendingUniqueIndex1780510000000 implements MigrationInterface {
  name = 'AddAgentsOrgActivePendingUniqueIndex1780510000000';

  // CONCURRENTLY requires running outside a transaction (Postgres restriction).
  // TypeORM respects this flag and runs the migration without BEGIN/COMMIT.
  transaction = false;

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Deterministic dedup: keep the newest ACTIVE/PENDING_REGISTRATION agent
    // per org, revoke the rest (see class doc for why "revoke" not "delete").
    await queryRunner.query(`
      WITH ranked AS (
        SELECT "agentId",
               ROW_NUMBER() OVER (
                 PARTITION BY "organizationId"
                 ORDER BY "createdDate" DESC, "agentId" DESC
               ) AS rn
        FROM "agents"
        WHERE status IN ('ACTIVE', 'PENDING_REGISTRATION')
      )
      UPDATE "agents" a
      SET status = 'REVOKED',
          "sessionTokenHash" = NULL,
          "tokenLookupKey" = NULL,
          "registrationTokenHash" = NULL,
          "registrationTokenExpiresAt" = NULL
      FROM ranked
      WHERE a."agentId" = ranked."agentId" AND ranked.rn > 1
    `);

    // Partial unique index: only ACTIVE/PENDING_REGISTRATION agents
    // participate in the constraint (REVOKED rows do not block re-registering
    // a fresh agent for the same org).
    await queryRunner.query(`
      CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "UQ_agents_org_active_pending"
        ON "agents" ("organizationId")
        WHERE status IN ('ACTIVE', 'PENDING_REGISTRATION')
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Plain DROP INDEX (no CONCURRENTLY): migration:revert wraps down() in a
    // transaction, and Postgres rejects CONCURRENTLY inside a transaction (25001).
    await queryRunner.query(`DROP INDEX IF EXISTS "UQ_agents_org_active_pending"`);
    // The dedup revocation performed by up() is intentionally NOT reversed —
    // there is no record of which rows were auto-revoked vs. already REVOKED
    // beforehand, and un-revoking would silently resurrect a
    // security-relevant state (an agent's session/registration credentials
    // were cleared). down() only removes the constraint.
  }
}
