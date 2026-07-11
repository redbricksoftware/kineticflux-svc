import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `notifications` table backing the in-app notification center (Flux D Phase
 * 4, Task 18). Schema mirrors `@kineticflux/shared-dto`'s `Notification`
 * entity exactly, including its two indexes:
 *   - (userId, readAt) — the bell's unread-count / list-for-user query path.
 *   - (organizationId, createdAt) — org-scoped admin/producer lookups.
 */
export class Notifications1780236002000 implements MigrationInterface {
  name = 'Notifications1780236002000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'notifications_type_enum') THEN
        CREATE TYPE "public"."notifications_type_enum" AS ENUM ('CREDIT_THRESHOLD','CREDIT_CUTOFF','CREDIT_OVERAGE','TIER_RATE_CHANGE');
      END IF;
    END $$;`);

    await queryRunner.query(`CREATE TABLE IF NOT EXISTS "notifications" (
      "notificationId" uuid PRIMARY KEY DEFAULT uuidv7(),
      "organizationId" uuid NOT NULL REFERENCES "organizations"("organizationId") ON DELETE CASCADE,
      "userId" uuid NOT NULL REFERENCES "users"("userId") ON DELETE CASCADE,
      "type" "public"."notifications_type_enum" NOT NULL,
      "title" character varying(255) NOT NULL,
      "body" text NOT NULL,
      "data" jsonb NOT NULL DEFAULT '{}',
      "readAt" TIMESTAMP WITH TIME ZONE,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
    )`);

    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "ix_notifications_user_read" ON "notifications" ("userId","readAt")`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "ix_notifications_org_created" ON "notifications" ("organizationId","createdAt")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "notifications"`);
    await queryRunner.query(`DROP TYPE IF EXISTS "public"."notifications_type_enum"`);
  }
}
