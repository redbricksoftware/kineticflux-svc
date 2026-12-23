import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The codes of password links whose mail is on its way. They are good already, beside the
 * one on the user, which takes over the code once its mail went out (svc-973-03). See
 * pendingPasswordLinks.ts.
 */
export class CreatePasswordLinkCodesPending1781380000000 implements MigrationInterface {
  name = 'CreatePasswordLinkCodesPending1781380000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "password_link_codes_pending" (
      "id" bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      "userId" uuid NOT NULL REFERENCES "users"("userId") ON DELETE CASCADE,
      "codeHash" text NOT NULL,
      "expiresAt" timestamptz NOT NULL
    )`);
    await queryRunner.query(`CREATE INDEX "IDX_password_link_codes_pending_userId" ON "password_link_codes_pending" ("userId")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "password_link_codes_pending"`);
  }
}
