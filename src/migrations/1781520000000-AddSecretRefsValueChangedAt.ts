import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * When a secret got the value it has, which tells how old the refresh token of a sign-in is (D125). `updatedDate`
 * does not: a new name and a new key change it too. Empty for the secrets of before: their age is not known.
 *
 * The default comes in a second statement, or the secrets of before would get the time of this migration.
 */
export class AddSecretRefsValueChangedAt1781520000000 implements MigrationInterface {
  name = 'AddSecretRefsValueChangedAt1781520000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "secret_refs" ADD COLUMN "valueChangedAt" timestamp with time zone`);
    await queryRunner.query(`ALTER TABLE "secret_refs" ALTER COLUMN "valueChangedAt" SET DEFAULT now()`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "secret_refs" DROP COLUMN "valueChangedAt"`);
  }
}
