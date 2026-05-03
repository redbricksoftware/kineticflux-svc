import { MigrationInterface, QueryRunner } from "typeorm";

export class CreateSecretAccessLogs1777835202910 implements MigrationInterface {
    name = 'CreateSecretAccessLogs1777835202910'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`CREATE TYPE "SecretAccessActorTypeENUM" AS ENUM ('USER', 'WORKER', 'SYSTEM')`);
        await queryRunner.query(`CREATE TYPE "SecretAccessActionENUM" AS ENUM ('READ', 'WRITE', 'DELETE', 'AUTH_FAILED')`);
        await queryRunner.query(`CREATE TYPE "SecretAccessSourceENUM" AS ENUM ('SVC', 'RUNNER')`);
        await queryRunner.query(`
            CREATE TABLE "SecretAccessLogs" (
                "accessLogId"    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
                "organizationId" uuid NOT NULL,
                "secretRefId"    uuid,
                "actorType"      "SecretAccessActorTypeENUM" NOT NULL,
                "actorId"        text NOT NULL,
                "action"         "SecretAccessActionENUM" NOT NULL,
                "source"         "SecretAccessSourceENUM" NOT NULL,
                "ipAddress"      inet,
                "succeeded"      boolean NOT NULL,
                "errorReason"    text,
                "createdAt"      timestamptz NOT NULL DEFAULT now(),
                CONSTRAINT "FK_SecretAccessLogs_org"
                    FOREIGN KEY ("organizationId") REFERENCES "Organizations"("organizationId"),
                CONSTRAINT "FK_SecretAccessLogs_secretRef"
                    FOREIGN KEY ("secretRefId") REFERENCES "SecretRefs"("secretRefId") ON DELETE SET NULL
            )
        `);
        await queryRunner.query(`CREATE INDEX "IX_SecretAccessLogs_org_time" ON "SecretAccessLogs" ("organizationId", "createdAt" DESC)`);
        await queryRunner.query(`CREATE INDEX "IX_SecretAccessLogs_ref_time" ON "SecretAccessLogs" ("secretRefId", "createdAt" DESC)`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX "IX_SecretAccessLogs_ref_time"`);
        await queryRunner.query(`DROP INDEX "IX_SecretAccessLogs_org_time"`);
        await queryRunner.query(`DROP TABLE "SecretAccessLogs"`);
        await queryRunner.query(`DROP TYPE "SecretAccessSourceENUM"`);
        await queryRunner.query(`DROP TYPE "SecretAccessActionENUM"`);
        await queryRunner.query(`DROP TYPE "SecretAccessActorTypeENUM"`);
    }
}
