import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Track A's flow_versions migration omitted the `modifiedByUserId` column that
 * StandardFields adds via `@Column(() => StandardFields, { prefix: false })`.
 * TypeORM at runtime tries to insert into the column on every save, crashing
 * with `column "modifiedByUserId" of relation "flow_versions" does not exist`.
 */
export class AddModifiedByToFlowVersions1778100000003 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flow_versions" ADD COLUMN "modifiedByUserId" uuid`);
    await queryRunner.query(`ALTER TABLE "flow_versions" ADD CONSTRAINT "FK_flow_versions_modifiedByUser" FOREIGN KEY ("modifiedByUserId") REFERENCES "users"("userId") ON UPDATE NO ACTION ON DELETE NO ACTION`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flow_versions" DROP CONSTRAINT "FK_flow_versions_modifiedByUser"`);
    await queryRunner.query(`ALTER TABLE "flow_versions" DROP COLUMN "modifiedByUserId"`);
  }
}
