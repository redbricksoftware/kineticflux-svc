import { MigrationInterface, QueryRunner } from 'typeorm';

export class FlowsAndRuns1777757317066 implements MigrationInterface {
  name = 'FlowsAndRuns1777757317066';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "Flows" ("flowId" uuid NOT NULL DEFAULT uuid_generate_v4(), "organizationId" uuid NOT NULL, "name" character varying NOT NULL, "data" jsonb NOT NULL DEFAULT '{"vertices":[],"edges":[]}', "isActive" boolean NOT NULL DEFAULT true, "modifiedByUserId" uuid, "deletedDate" TIMESTAMP, "createdDate" TIMESTAMP NOT NULL DEFAULT now(), "updatedDate" TIMESTAMP NOT NULL DEFAULT now(), CONSTRAINT "PK_d42bc63faf04df5e8a9b1fb3de8" PRIMARY KEY ("flowId"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_a2140364540fb7bf7cddfe3e4e" ON "Flows" ("organizationId") `,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."FlowRuns_status_enum" AS ENUM('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'TIMED_OUT', 'CANCELLED')`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."FlowRuns_triggeredby_enum" AS ENUM('API', 'MANUAL_UI', 'MANUAL_RERUN', 'WEBHOOK', 'SCHEDULE', 'MCP')`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."FlowRuns_prioritytier_enum" AS ENUM('HIGH', 'DEFAULT', 'LOW')`,
    );
    await queryRunner.query(
      `CREATE TABLE "FlowRuns" ("flowRunId" uuid NOT NULL DEFAULT uuid_generate_v4(), "organizationId" uuid NOT NULL, "flowId" uuid NOT NULL, "parentFlowRunId" uuid, "status" "public"."FlowRuns_status_enum" NOT NULL, "triggeredBy" "public"."FlowRuns_triggeredby_enum" NOT NULL, "actorUserId" uuid, "priorityTier" "public"."FlowRuns_prioritytier_enum" NOT NULL, "inputs" jsonb NOT NULL DEFAULT '{}', "result" jsonb, "error" jsonb, "attempt" integer NOT NULL DEFAULT '1', "maxRetries" integer NOT NULL DEFAULT '3', "autoRetry" boolean NOT NULL DEFAULT true, "timeoutSeconds" integer, "workerId" text, "startedAt" TIMESTAMP WITH TIME ZONE, "finishedAt" TIMESTAMP WITH TIME ZONE, "heartbeatAt" TIMESTAMP WITH TIME ZONE, "enqueuedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "modifiedByUserId" uuid, "deletedDate" TIMESTAMP, "createdDate" TIMESTAMP NOT NULL DEFAULT now(), "updatedDate" TIMESTAMP NOT NULL DEFAULT now(), CONSTRAINT "PK_4be505ddf382060c8e8467783de" PRIMARY KEY ("flowRunId"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_46a954c80e2a2de98acfc4bece" ON "FlowRuns" ("parentFlowRunId") `,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_c3ab035711a6f1896588138fed" ON "FlowRuns" ("status", "heartbeatAt") `,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_e39d9d60e0bb66763ebb656715" ON "FlowRuns" ("organizationId", "status") `,
    );
    await queryRunner.query(
      `ALTER TABLE "Organizations" ADD "runsMaxConcurrent" integer NOT NULL DEFAULT '5'`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."Organizations_runsprioritytier_enum" AS ENUM('HIGH', 'DEFAULT', 'LOW')`,
    );
    await queryRunner.query(
      `ALTER TABLE "Organizations" ADD "runsPriorityTier" "public"."Organizations_runsprioritytier_enum" NOT NULL DEFAULT 'DEFAULT'`,
    );
    await queryRunner.query(
      `ALTER TABLE "Flows" ADD CONSTRAINT "FK_a2140364540fb7bf7cddfe3e4ec" FOREIGN KEY ("organizationId") REFERENCES "Organizations"("organizationId") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "Flows" ADD CONSTRAINT "FK_cb27c766687f471ea1ae08137da" FOREIGN KEY ("modifiedByUserId") REFERENCES "Users"("userId") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "FlowRuns" ADD CONSTRAINT "FK_e0bec139f355fc56176509c5b0e" FOREIGN KEY ("organizationId") REFERENCES "Organizations"("organizationId") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "FlowRuns" ADD CONSTRAINT "FK_9222cf8fc1ed3f9e22da5288e82" FOREIGN KEY ("flowId") REFERENCES "Flows"("flowId") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "FlowRuns" ADD CONSTRAINT "FK_46a954c80e2a2de98acfc4becec" FOREIGN KEY ("parentFlowRunId") REFERENCES "FlowRuns"("flowRunId") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "FlowRuns" ADD CONSTRAINT "FK_2eb274007b4816b7e5b5e4aade7" FOREIGN KEY ("actorUserId") REFERENCES "Users"("userId") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "FlowRuns" ADD CONSTRAINT "FK_6544af9a886afd0fbdba46727eb" FOREIGN KEY ("modifiedByUserId") REFERENCES "Users"("userId") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "FlowRuns" DROP CONSTRAINT "FK_6544af9a886afd0fbdba46727eb"`,
    );
    await queryRunner.query(
      `ALTER TABLE "FlowRuns" DROP CONSTRAINT "FK_2eb274007b4816b7e5b5e4aade7"`,
    );
    await queryRunner.query(
      `ALTER TABLE "FlowRuns" DROP CONSTRAINT "FK_46a954c80e2a2de98acfc4becec"`,
    );
    await queryRunner.query(
      `ALTER TABLE "FlowRuns" DROP CONSTRAINT "FK_9222cf8fc1ed3f9e22da5288e82"`,
    );
    await queryRunner.query(
      `ALTER TABLE "FlowRuns" DROP CONSTRAINT "FK_e0bec139f355fc56176509c5b0e"`,
    );
    await queryRunner.query(
      `ALTER TABLE "Flows" DROP CONSTRAINT "FK_cb27c766687f471ea1ae08137da"`,
    );
    await queryRunner.query(
      `ALTER TABLE "Flows" DROP CONSTRAINT "FK_a2140364540fb7bf7cddfe3e4ec"`,
    );
    await queryRunner.query(
      `ALTER TABLE "Organizations" DROP COLUMN "runsPriorityTier"`,
    );
    await queryRunner.query(
      `DROP TYPE "public"."Organizations_runsprioritytier_enum"`,
    );
    await queryRunner.query(
      `ALTER TABLE "Organizations" DROP COLUMN "runsMaxConcurrent"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_e39d9d60e0bb66763ebb656715"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_c3ab035711a6f1896588138fed"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_46a954c80e2a2de98acfc4bece"`,
    );
    await queryRunner.query(`DROP TABLE "FlowRuns"`);
    await queryRunner.query(`DROP TYPE "public"."FlowRuns_prioritytier_enum"`);
    await queryRunner.query(`DROP TYPE "public"."FlowRuns_triggeredby_enum"`);
    await queryRunner.query(`DROP TYPE "public"."FlowRuns_status_enum"`);
    await queryRunner.query(
      `DROP INDEX "public"."IDX_a2140364540fb7bf7cddfe3e4e"`,
    );
    await queryRunner.query(`DROP TABLE "Flows"`);
  }
}
