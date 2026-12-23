import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Saved secrets for runs on on-prem agents (svc-003-03). Only adds, and nothing
 * is sent until an organization turns it on and allows single secrets.
 */
export class AddAgentSecretDelivery1781390000000 implements MigrationInterface {
  name = 'AddAgentSecretDelivery1781390000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "agents" ADD COLUMN "publicKey" text, ADD COLUMN "publicKeyEnrolledAt" timestamptz, ADD COLUMN "enrolmentCodeHash" text, ADD COLUMN "enrolmentCodeExpiresAt" timestamptz, ADD COLUMN "registrationBringsKey" boolean NOT NULL DEFAULT false`,
    );
    await queryRunner.query(`ALTER TABLE "organizations" ADD COLUMN "agentSecretsEnabled" boolean NOT NULL DEFAULT false`);
    await queryRunner.query(`ALTER TABLE "secret_refs" ADD COLUMN "allowedOnAgents" boolean NOT NULL DEFAULT false`);
    await queryRunner.query(`ALTER TABLE "secret_access_logs" ADD COLUMN "flowRunId" uuid`);
    await queryRunner.query(`CREATE INDEX "IDX_secret_access_logs_actor_of_run" ON "secret_access_logs" ("actorId") WHERE "flowRunId" IS NOT NULL`);
    await queryRunner.query(`ALTER TYPE "secret_access_logs_actortype_enum" ADD VALUE IF NOT EXISTS 'AGENT'`);
    await queryRunner.query(`CREATE TABLE "agent_secret_deliveries" (
      "flowRunId" uuid NOT NULL,
      "nonce" text NOT NULL,
      "attempt" integer NOT NULL,
      "agentId" uuid NOT NULL,
      "organizationId" uuid NOT NULL,
      "connectorInstanceId" uuid,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "PK_agent_secret_deliveries" PRIMARY KEY ("flowRunId", "nonce"))`);
    await queryRunner.query(`CREATE INDEX "IDX_agent_secret_deliveries_agent_created" ON "agent_secret_deliveries" ("agentId", "createdAt")`);
  }

  /** Leaves AGENT in the enum: Postgres cannot take a value out, and rows may have it. */
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "agent_secret_deliveries"`);
    await queryRunner.query(`DROP INDEX "IDX_secret_access_logs_actor_of_run"`);
    await queryRunner.query(`ALTER TABLE "secret_access_logs" DROP COLUMN "flowRunId"`);
    await queryRunner.query(`ALTER TABLE "secret_refs" DROP COLUMN "allowedOnAgents"`);
    await queryRunner.query(`ALTER TABLE "organizations" DROP COLUMN "agentSecretsEnabled"`);
    await queryRunner.query(`ALTER TABLE "agents" DROP COLUMN "publicKey", DROP COLUMN "publicKeyEnrolledAt", DROP COLUMN "enrolmentCodeHash", DROP COLUMN "enrolmentCodeExpiresAt", DROP COLUMN "registrationBringsKey"`);
  }
}
