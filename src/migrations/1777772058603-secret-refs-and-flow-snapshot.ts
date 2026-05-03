import { MigrationInterface, QueryRunner } from 'typeorm';

export class SecretRefsAndFlowSnapshot1777772058603 implements MigrationInterface {
  name = 'SecretRefsAndFlowSnapshot1777772058603';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TYPE "public"."SecretRefs_kind_enum" AS ENUM('API_KEY', 'OAUTH_TOKEN', 'DB_PASSWORD', 'WEBHOOK_SECRET', 'GENERIC')`,
    );
    await queryRunner.query(
      `CREATE TABLE "SecretRefs" ("secretRefId" uuid NOT NULL DEFAULT uuid_generate_v4(), "organizationId" uuid NOT NULL, "name" text NOT NULL, "kind" "public"."SecretRefs_kind_enum" NOT NULL, "vaultPath" text NOT NULL, "isActive" boolean NOT NULL DEFAULT true, "modifiedByUserId" uuid, "deletedDate" TIMESTAMP, "createdDate" TIMESTAMP NOT NULL DEFAULT now(), "updatedDate" TIMESTAMP NOT NULL DEFAULT now(), CONSTRAINT "UQ_SecretRefs_org_name" UNIQUE ("organizationId", "name"), CONSTRAINT "PK_e7cfc6bcef48c52db2dda3bffa0" PRIMARY KEY ("secretRefId"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_e426c5d7fc8b034e3b5db1d18d" ON "SecretRefs" ("organizationId") `,
    );
    await queryRunner.query(
      `CREATE TABLE "FlowSecretBindings" ("flowSecretBindingId" uuid NOT NULL DEFAULT uuid_generate_v4(), "flowId" uuid NOT NULL, "nodeId" text NOT NULL, "secretRefId" uuid NOT NULL, "fieldPath" text NOT NULL, "modifiedByUserId" uuid, "deletedDate" TIMESTAMP, "createdDate" TIMESTAMP NOT NULL DEFAULT now(), "updatedDate" TIMESTAMP NOT NULL DEFAULT now(), CONSTRAINT "UQ_FlowSecretBindings_flow_node_field" UNIQUE ("flowId", "nodeId", "fieldPath"), CONSTRAINT "PK_91f459f1089ea55b3d41b7f3bc2" PRIMARY KEY ("flowSecretBindingId"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_4ca0a55a28e981af594acfc4d9" ON "FlowSecretBindings" ("flowId") `,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_400ab29476f8edd288489c2fe5" ON "FlowSecretBindings" ("secretRefId") `,
    );
    await queryRunner.query(
      `CREATE INDEX "IX_FlowSecretBindings_secretRef_flow" ON "FlowSecretBindings" ("secretRefId", "flowId") `,
    );
    await queryRunner.query(
      `ALTER TABLE "FlowRuns" ADD "flowSnapshot" jsonb NOT NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "Flows" ALTER COLUMN "data" SET DEFAULT '{"nodes":[],"edges":[],"viewport":{"x":0,"y":0,"zoom":1}}'`,
    );
    // Defensive: rewrite any existing rows still on the old shape (pre-launch this is zero rows).
    await queryRunner.query(
      `UPDATE "Flows" SET "data" = '{"nodes":[],"edges":[],"viewport":{"x":0,"y":0,"zoom":1}}' WHERE "data"::jsonb ? 'vertices'`,
    );
    await queryRunner.query(
      `ALTER TABLE "SecretRefs" ADD CONSTRAINT "FK_e426c5d7fc8b034e3b5db1d18df" FOREIGN KEY ("organizationId") REFERENCES "Organizations"("organizationId") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "SecretRefs" ADD CONSTRAINT "FK_c9842f8c1c1cbae5e52eb493643" FOREIGN KEY ("modifiedByUserId") REFERENCES "Users"("userId") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "FlowSecretBindings" ADD CONSTRAINT "FK_4ca0a55a28e981af594acfc4d97" FOREIGN KEY ("flowId") REFERENCES "Flows"("flowId") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "FlowSecretBindings" ADD CONSTRAINT "FK_400ab29476f8edd288489c2fe5f" FOREIGN KEY ("secretRefId") REFERENCES "SecretRefs"("secretRefId") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "FlowSecretBindings" ADD CONSTRAINT "FK_285b24debc2785cc948e9c24be5" FOREIGN KEY ("modifiedByUserId") REFERENCES "Users"("userId") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "FlowSecretBindings" DROP CONSTRAINT "FK_285b24debc2785cc948e9c24be5"`,
    );
    await queryRunner.query(
      `ALTER TABLE "FlowSecretBindings" DROP CONSTRAINT "FK_400ab29476f8edd288489c2fe5f"`,
    );
    await queryRunner.query(
      `ALTER TABLE "FlowSecretBindings" DROP CONSTRAINT "FK_4ca0a55a28e981af594acfc4d97"`,
    );
    await queryRunner.query(
      `ALTER TABLE "SecretRefs" DROP CONSTRAINT "FK_c9842f8c1c1cbae5e52eb493643"`,
    );
    await queryRunner.query(
      `ALTER TABLE "SecretRefs" DROP CONSTRAINT "FK_e426c5d7fc8b034e3b5db1d18df"`,
    );
    await queryRunner.query(
      `ALTER TABLE "Flows" ALTER COLUMN "data" SET DEFAULT '{"edges": [], "vertices": []}'`,
    );
    await queryRunner.query(
      `ALTER TABLE "FlowRuns" DROP COLUMN "flowSnapshot"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IX_FlowSecretBindings_secretRef_flow"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_400ab29476f8edd288489c2fe5"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_4ca0a55a28e981af594acfc4d9"`,
    );
    await queryRunner.query(`DROP TABLE "FlowSecretBindings"`);
    await queryRunner.query(
      `DROP INDEX "public"."IDX_e426c5d7fc8b034e3b5db1d18d"`,
    );
    await queryRunner.query(`DROP TABLE "SecretRefs"`);
    await queryRunner.query(`DROP TYPE "public"."SecretRefs_kind_enum"`);
  }
}
