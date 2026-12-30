import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * For the public token service: runs whose runtime it has refused, and what it last said
 * about the credit limits of an organization.
 */
export class CreateRefusedFlowComputeAndCreditLimitStates1781540000000 implements MigrationInterface {
  name = 'CreateRefusedFlowComputeAndCreditLimitStates1781540000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "refused_flow_compute" (
        "flowRunId" uuid NOT NULL,
        "organizationId" uuid NOT NULL,
        "refusals" integer NOT NULL DEFAULT 1,
        "lastRefusal" text NOT NULL,
        "nextAttemptAt" TIMESTAMP WITH TIME ZONE,
        CONSTRAINT "pk_refused_flow_compute" PRIMARY KEY ("flowRunId"),
        CONSTRAINT "fk_refused_flow_compute_organization" FOREIGN KEY ("organizationId") REFERENCES "organizations" ("organizationId") ON DELETE CASCADE
      )
    `);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_refused_flow_compute_organization" ON "refused_flow_compute" ("organizationId")`);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "credit_limit_states" (
        "organizationId" uuid NOT NULL,
        "limited" boolean NOT NULL,
        "changedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
        CONSTRAINT "pk_credit_limit_states" PRIMARY KEY ("organizationId"),
        CONSTRAINT "fk_credit_limit_states_organization" FOREIGN KEY ("organizationId") REFERENCES "organizations" ("organizationId") ON DELETE CASCADE
      )
    `);
    // Bodies for the private token service, which nobody takes any more. There are no production
    // users: they are test data.
    await queryRunner.query(`DELETE FROM "unsent_usage" WHERE NOT ("body" ? 'payer')`);
    // The public token service starts with a database of its own: TokenSvcProvisioningScheduler
    // creates every organization there. One that it has already stays as it is.
    await queryRunner.query(`UPDATE "token_webhook_configs" SET "tokenSvcOrgId" = NULL WHERE "tokenSvcOrgId" IS NOT NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "credit_limit_states"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "refused_flow_compute"`);
  }
}
