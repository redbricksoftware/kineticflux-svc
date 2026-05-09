import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Track B (webhook triggers Phase 1) added the `Trigger` and `WebhookDelivery`
 * entities to shared-dto + svc but never wrote the matching migration. Tables
 * only existed when running with `synchronize: true` (RUN_LEVEL=LOCAL). With
 * migrations-only mode, ingress crashed with `relation "triggers" does not
 * exist`. This migration creates both tables + their enums.
 */
export class AddTriggerAndWebhookDelivery1778100000002 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TYPE "public"."triggers_kind_enum" AS ENUM('WEBHOOK', 'SCHEDULE', 'QUEUE', 'MANUAL')`);
    await queryRunner.query(`CREATE TYPE "public"."webhook_deliveries_result_enum" AS ENUM('ACCEPTED', 'SIGNATURE_INVALID', 'REPLAY_WINDOW_EXPIRED', 'PAYLOAD_TOO_LARGE', 'TRIGGER_DISABLED', 'NOT_FOUND', 'BAD_REQUEST', 'ERROR')`);

    await queryRunner.query(`
      CREATE TABLE "triggers" (
        "triggerId" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "organizationId" uuid NOT NULL,
        "flowId" uuid NOT NULL,
        "vertexId" text NOT NULL,
        "kind" "public"."triggers_kind_enum" NOT NULL,
        "name" text,
        "enabled" boolean NOT NULL DEFAULT true,
        "config" jsonb NOT NULL DEFAULT '{}',
        "signingSecretRefId" uuid,
        "lastTriggeredAt" TIMESTAMP WITH TIME ZONE,
        "deletedDate" TIMESTAMP,
        "createdDate" TIMESTAMP NOT NULL DEFAULT now(),
        "updatedDate" TIMESTAMP NOT NULL DEFAULT now(),
        "modifiedByUserId" uuid,
        CONSTRAINT "PK_triggers" PRIMARY KEY ("triggerId"),
        CONSTRAINT "UQ_triggers_flow_vertex" UNIQUE ("flowId", "vertexId")
      )
    `);
    await queryRunner.query(`CREATE INDEX "IX_triggers_flow" ON "triggers" ("flowId")`);
    await queryRunner.query(`CREATE INDEX "IX_triggers_org_kind" ON "triggers" ("organizationId", "kind")`);
    await queryRunner.query(`CREATE INDEX "IDX_triggers_organizationId" ON "triggers" ("organizationId")`);

    await queryRunner.query(`
      ALTER TABLE "triggers"
        ADD CONSTRAINT "FK_triggers_org" FOREIGN KEY ("organizationId") REFERENCES "organizations"("organizationId") ON UPDATE NO ACTION ON DELETE NO ACTION,
        ADD CONSTRAINT "FK_triggers_flow" FOREIGN KEY ("flowId") REFERENCES "flows"("flowId") ON UPDATE NO ACTION ON DELETE CASCADE,
        ADD CONSTRAINT "FK_triggers_secret" FOREIGN KEY ("signingSecretRefId") REFERENCES "secret_refs"("secretRefId") ON UPDATE NO ACTION ON DELETE RESTRICT,
        ADD CONSTRAINT "FK_triggers_modifiedByUser" FOREIGN KEY ("modifiedByUserId") REFERENCES "users"("userId") ON UPDATE NO ACTION ON DELETE NO ACTION
    `);

    await queryRunner.query(`
      CREATE TABLE "webhook_deliveries" (
        "webhookDeliveryId" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "organizationId" uuid NOT NULL,
        "triggerId" uuid,
        "flowId" uuid,
        "flowRunId" uuid,
        "result" "public"."webhook_deliveries_result_enum" NOT NULL,
        "receivedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "sourceIp" text,
        "userAgent" text,
        "bodyHash" text,
        "sigHeader" text,
        "status" int NOT NULL,
        "latencyMs" int,
        "errorMessage" text,
        CONSTRAINT "PK_webhook_deliveries" PRIMARY KEY ("webhookDeliveryId")
      )
    `);
    await queryRunner.query(`CREATE INDEX "IX_webhook_deliveries_trigger_received" ON "webhook_deliveries" ("triggerId", "receivedAt")`);
    await queryRunner.query(`CREATE INDEX "IX_webhook_deliveries_received" ON "webhook_deliveries" ("receivedAt")`);
    await queryRunner.query(`CREATE INDEX "IDX_webhook_deliveries_organizationId" ON "webhook_deliveries" ("organizationId")`);

    await queryRunner.query(`
      ALTER TABLE "webhook_deliveries"
        ADD CONSTRAINT "FK_webhook_deliveries_org" FOREIGN KEY ("organizationId") REFERENCES "organizations"("organizationId") ON UPDATE NO ACTION ON DELETE NO ACTION,
        ADD CONSTRAINT "FK_webhook_deliveries_trigger" FOREIGN KEY ("triggerId") REFERENCES "triggers"("triggerId") ON UPDATE NO ACTION ON DELETE SET NULL,
        ADD CONSTRAINT "FK_webhook_deliveries_flow" FOREIGN KEY ("flowId") REFERENCES "flows"("flowId") ON UPDATE NO ACTION ON DELETE SET NULL,
        ADD CONSTRAINT "FK_webhook_deliveries_flowrun" FOREIGN KEY ("flowRunId") REFERENCES "flow_runs"("flowRunId") ON UPDATE NO ACTION ON DELETE SET NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "webhook_deliveries"`);
    await queryRunner.query(`DROP TABLE "triggers"`);
    await queryRunner.query(`DROP TYPE "public"."webhook_deliveries_result_enum"`);
    await queryRunner.query(`DROP TYPE "public"."triggers_kind_enum"`);
  }
}
