import { MigrationInterface, QueryRunner } from 'typeorm';

export class ConsentNotices1780235896000 implements MigrationInterface {
  name = 'ConsentNotices1780235896000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const [name, values] of [
      ['consent_gate_type_enum', `'FEATURE','APP_WIDE'`],
      ['consent_feature_key_enum', `'COMMUNITY_TEMPLATES','COMMUNITY_FORUM'`],
      ['consent_ack_mode_enum', `'PER_USER','ORG'`],
      ['consent_frequency_enum', `'ONCE','EVERY_TIME'`],
      ['consent_notice_status_enum', `'DRAFT','ACTIVE','ARCHIVED'`],
    ] as const) {
      await queryRunner.query(`DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = '${name}') THEN
          CREATE TYPE "public"."${name}" AS ENUM (${values});
        END IF;
      END $$;`);
    }

    await queryRunner.query(`CREATE TABLE IF NOT EXISTS "consent_notices" (
      "noticeId" uuid PRIMARY KEY DEFAULT uuidv7(),
      "key" character varying(128) NOT NULL,
      "title" character varying(255) NOT NULL,
      "body" text NOT NULL,
      "version" integer NOT NULL DEFAULT 1,
      "gateType" "public"."consent_gate_type_enum" NOT NULL,
      "featureKey" "public"."consent_feature_key_enum",
      "ackMode" "public"."consent_ack_mode_enum" NOT NULL,
      "minAckRole" character varying(32),
      "targetRoles" jsonb NOT NULL DEFAULT '[]'::jsonb,
      "frequency" "public"."consent_frequency_enum" NOT NULL,
      "everyTimeTtlHours" integer NOT NULL DEFAULT 24,
      "status" "public"."consent_notice_status_enum" NOT NULL DEFAULT 'DRAFT',
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "ck_consent_notice_feature_coherence" CHECK (
        ("gateType" = 'FEATURE' AND "featureKey" IS NOT NULL)
        OR ("gateType" = 'APP_WIDE' AND "featureKey" IS NULL)),
      CONSTRAINT "ck_consent_notice_every_time_feature" CHECK (
        NOT ("frequency" = 'EVERY_TIME' AND "gateType" = 'APP_WIDE')),
      CONSTRAINT "ck_consent_notice_org_min_role" CHECK (
        ("ackMode" = 'ORG' AND "minAckRole" IS NOT NULL)
        OR ("ackMode" = 'PER_USER' AND "minAckRole" IS NULL))
    )`);
    await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS "uq_consent_notices_key" ON "consent_notices" ("key")`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "ix_consent_notices_status" ON "consent_notices" ("status")`);

    await queryRunner.query(`CREATE TABLE IF NOT EXISTS "consent_acknowledgements" (
      "ackId" uuid PRIMARY KEY DEFAULT uuidv7(),
      "noticeId" uuid NOT NULL REFERENCES "consent_notices"("noticeId") ON DELETE CASCADE,
      "noticeVersion" integer NOT NULL,
      "organizationId" uuid NOT NULL REFERENCES "organizations"("organizationId") ON DELETE CASCADE,
      "userId" uuid,
      "ackedByUserId" uuid NOT NULL,
      "ackedByRole" character varying(32) NOT NULL,
      "frequency" "public"."consent_frequency_enum" NOT NULL,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
    )`);
    await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS "uq_consent_acks_once_per_user"
      ON "consent_acknowledgements" ("noticeId","noticeVersion","organizationId","userId")
      WHERE "frequency" = 'ONCE' AND "userId" IS NOT NULL`);
    await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS "uq_consent_acks_once_org"
      ON "consent_acknowledgements" ("noticeId","noticeVersion","organizationId")
      WHERE "frequency" = 'ONCE' AND "userId" IS NULL`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "ix_consent_acks_lookup"
      ON "consent_acknowledgements" ("noticeId","organizationId","userId","createdAt")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "consent_acknowledgements"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "consent_notices"`);
    for (const name of [
      'consent_notice_status_enum',
      'consent_frequency_enum',
      'consent_ack_mode_enum',
      'consent_feature_key_enum',
      'consent_gate_type_enum',
    ]) {
      await queryRunner.query(`DROP TYPE IF EXISTS "public"."${name}"`);
    }
  }
}
