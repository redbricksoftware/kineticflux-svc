import { MigrationInterface, QueryRunner } from 'typeorm';

export class AgentsAndExecutionTarget1781800000000 implements MigrationInterface {
  name = 'AgentsAndExecutionTarget1781800000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TYPE "agent_status_enum" AS ENUM ('PENDING_REGISTRATION', 'ACTIVE', 'REVOKED')
    `);

    await queryRunner.query(`
      CREATE TABLE "agents" (
        "agentId" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "organizationId" uuid NOT NULL,
        "name" text NOT NULL,
        "description" text,
        "status" "agent_status_enum" NOT NULL,
        "registrationTokenHash" text,
        "registrationTokenExpiresAt" timestamptz,
        "sessionTokenHash" text,
        "lastConnectedAt" timestamptz,
        "lastConnectedFromIp" text,
        "lastDisconnectedAt" timestamptz,
        "runsMaxConcurrent" int NOT NULL DEFAULT 5,
        "egressIpAllowlist" text[],
        "deletedDate" timestamptz,
        "createdDate" timestamptz NOT NULL DEFAULT now(),
        "updatedDate" timestamptz NOT NULL DEFAULT now(),
        "modifiedByUserId" uuid,
        CONSTRAINT "FK_agents_org" FOREIGN KEY ("organizationId")
          REFERENCES "organizations"("organizationId") ON DELETE CASCADE
      )
    `);

    await queryRunner.query(`CREATE INDEX "IDX_agents_org_status" ON "agents" ("organizationId", "status")`);
    await queryRunner.query(`CREATE INDEX "IDX_agents_status" ON "agents" ("status")`);

    await queryRunner.query(`ALTER TABLE "flows" ADD COLUMN "executionTargetAgentId" uuid`);
    await queryRunner.query(`
      ALTER TABLE "flows" ADD CONSTRAINT "FK_flows_agent"
        FOREIGN KEY ("executionTargetAgentId") REFERENCES "agents"("agentId") ON DELETE RESTRICT
    `);
    await queryRunner.query(`CREATE INDEX "IDX_flows_agent" ON "flows" ("executionTargetAgentId")`);

    await queryRunner.query(`ALTER TABLE "flow_runs" ADD COLUMN "executionTargetAgentId" uuid`);
    await queryRunner.query(`ALTER TABLE "flow_runs" ADD COLUMN "retryAvailableAt" timestamptz`);
    await queryRunner.query(`CREATE INDEX "IDX_flow_runs_agent_status" ON "flow_runs" ("executionTargetAgentId", "status")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_flow_runs_agent_status"`);
    await queryRunner.query(`ALTER TABLE "flow_runs" DROP COLUMN IF EXISTS "retryAvailableAt"`);
    await queryRunner.query(`ALTER TABLE "flow_runs" DROP COLUMN IF EXISTS "executionTargetAgentId"`);

    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_flows_agent"`);
    await queryRunner.query(`ALTER TABLE "flows" DROP CONSTRAINT IF EXISTS "FK_flows_agent"`);
    await queryRunner.query(`ALTER TABLE "flows" DROP COLUMN IF EXISTS "executionTargetAgentId"`);

    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_agents_status"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_agents_org_status"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "agents"`);
    await queryRunner.query(`DROP TYPE IF EXISTS "agent_status_enum"`);
  }
}
