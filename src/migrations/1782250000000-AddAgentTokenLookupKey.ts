import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * MIG-5 (Lane S, pre-launch hardening).
 *
 * Adds the non-secret `tokenLookupKey` index column to `agents` so the bearer-token
 * auth path can find the candidate agent row by an indexed equality predicate
 * instead of an O(N) argon2 scan over every active agent (H12 DoS fix).
 *
 * The column is populated at token issuance by svc (`deriveLookupKey`) — it is an
 * HMAC index of the bearer token, NOT the token hash, so it carries no secret material.
 *
 * The index is PARTIAL (`WHERE "status" = 'ACTIVE'`) because the auth lookup only ever
 * matches ACTIVE agents; revoked/pending rows null out the column. It is built with
 * CREATE INDEX CONCURRENTLY so it does not lock the table on a live deployment — which
 * requires this migration to run OUTSIDE a transaction.
 *
 * Audit ref: prod-review-runner-svc-2026-05-28.md HIGH agentAuth.service.ts:40
 */
export class AddAgentTokenLookupKey1782250000000 implements MigrationInterface {
  name = 'AddAgentTokenLookupKey1782250000000';

  // CREATE INDEX CONCURRENTLY cannot run inside a transaction block.
  public transaction = false;

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "tokenLookupKey" text`);
    await queryRunner.query(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS "ix_agents_token_lookup" ` +
        `ON "agents" ("tokenLookupKey") WHERE "status" = 'ACTIVE'`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX CONCURRENTLY IF EXISTS "ix_agents_token_lookup"`);
    await queryRunner.query(`ALTER TABLE "agents" DROP COLUMN IF EXISTS "tokenLookupKey"`);
  }
}
