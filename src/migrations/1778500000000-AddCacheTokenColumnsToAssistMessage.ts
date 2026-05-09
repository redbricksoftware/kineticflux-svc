import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddCacheTokenColumnsToAssistMessage1778500000000 implements MigrationInterface {
  name = 'AddCacheTokenColumnsToAssistMessage1778500000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "assist_messages" ADD COLUMN "cacheCreationTokens" integer NULL`);
    await q.query(`ALTER TABLE "assist_messages" ADD COLUMN "cacheReadTokens" integer NULL`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "assist_messages" DROP COLUMN "cacheReadTokens"`);
    await q.query(`ALTER TABLE "assist_messages" DROP COLUMN "cacheCreationTokens"`);
  }
}
