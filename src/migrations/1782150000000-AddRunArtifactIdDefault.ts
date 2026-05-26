import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddRunArtifactIdDefault1782150000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE run_artifact ALTER COLUMN "runArtifactId" SET DEFAULT uuidv7();`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE run_artifact ALTER COLUMN "runArtifactId" DROP DEFAULT;`);
  }
}
