import { MigrationInterface, QueryRunner } from 'typeorm';

export class DropSecretAccessLogsSecretRefFK1777856524048 implements MigrationInterface {
  name = 'DropSecretAccessLogsSecretRefFK1777856524048';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const rows: Array<{ conname: string }> = await queryRunner.query(`
      SELECT c.conname
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_class rt ON rt.oid = c.confrelid
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
      WHERE c.contype = 'f'
        AND t.relname = 'SecretAccessLogs'
        AND rt.relname = 'SecretRefs'
        AND a.attname = 'secretRefId'
    `);
    for (const { conname } of rows) {
      await queryRunner.query(
        `ALTER TABLE "SecretAccessLogs" DROP CONSTRAINT "${conname}"`,
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "SecretAccessLogs"
      ADD CONSTRAINT "FK_SecretAccessLogs_secretRef"
      FOREIGN KEY ("secretRefId") REFERENCES "SecretRefs"("secretRefId") ON DELETE SET NULL
    `);
  }
}
