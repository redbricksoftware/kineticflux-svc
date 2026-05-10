import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * flow_runs.actorUserId and flow_runs.modifiedByUserId both reference users.userId
 * but were created without ON DELETE behavior. Both columns are nullable, so
 * deleting a user that authored or modified a run shouldn't cascade-delete the
 * run nor block the user delete — switch to ON DELETE SET NULL.
 *
 * Symptom that drove this: e2e test cleanup (deleteBootstrappedUser) failed
 * with `update or delete on table "users" violates foreign key constraint
 * "FK_2eb274007b4816b7e5b5e4aade7" on table "flow_runs"`.
 */
export class FlowRunUserFkSetNullOnDelete1779100000001 implements MigrationInterface {
  name = 'FlowRunUserFkSetNullOnDelete1779100000001';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flow_runs" DROP CONSTRAINT IF EXISTS "FK_2eb274007b4816b7e5b5e4aade7"`);
    await queryRunner.query(`ALTER TABLE "flow_runs" ADD CONSTRAINT "FK_2eb274007b4816b7e5b5e4aade7" FOREIGN KEY ("actorUserId") REFERENCES "users"("userId") ON DELETE SET NULL`);
    await queryRunner.query(`ALTER TABLE "flow_runs" DROP CONSTRAINT IF EXISTS "FK_6544af9a886afd0fbdba46727eb"`);
    await queryRunner.query(`ALTER TABLE "flow_runs" ADD CONSTRAINT "FK_6544af9a886afd0fbdba46727eb" FOREIGN KEY ("modifiedByUserId") REFERENCES "users"("userId") ON DELETE SET NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flow_runs" DROP CONSTRAINT IF EXISTS "FK_2eb274007b4816b7e5b5e4aade7"`);
    await queryRunner.query(`ALTER TABLE "flow_runs" ADD CONSTRAINT "FK_2eb274007b4816b7e5b5e4aade7" FOREIGN KEY ("actorUserId") REFERENCES "users"("userId")`);
    await queryRunner.query(`ALTER TABLE "flow_runs" DROP CONSTRAINT IF EXISTS "FK_6544af9a886afd0fbdba46727eb"`);
    await queryRunner.query(`ALTER TABLE "flow_runs" ADD CONSTRAINT "FK_6544af9a886afd0fbdba46727eb" FOREIGN KEY ("modifiedByUserId") REFERENCES "users"("userId")`);
  }
}
