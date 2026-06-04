import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * shared-dto-15: change impersonation_sessions.reason from text → varchar(500).
 *
 * shared-dto tightened the ImpersonationSession.reason column to
 * `@Column({ type: 'varchar', length: 500 })` to mirror the documented 10-500
 * char contract at the DB layer (the 10-char floor remains enforced by the svc
 * ImpersonationSessionCreateDTO). svc must align its schema or TypeORM reports
 * column drift.
 *
 * Safe in both directions: no existing reason exceeds 500 chars (the create DTO
 * already capped them at 500), so the narrowing TYPE change cannot truncate.
 * USING is unnecessary — text → varchar(500) is an implicit, lossless cast for
 * values within the length bound.
 *
 * Owned by the auth/impersonation domain (svc-auth-rbac slice).
 */
export class ImpersonationReasonVarchar500_1780235874000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "impersonation_sessions"
        ALTER COLUMN "reason" TYPE varchar(500)
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "impersonation_sessions"
        ALTER COLUMN "reason" TYPE text
    `);
  }
}
