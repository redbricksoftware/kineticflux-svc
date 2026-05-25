import { MigrationInterface, QueryRunner } from 'typeorm';

export class SeedMcpConnectorCatalog1781700000000 implements MigrationInterface {
  name = 'SeedMcpConnectorCatalog1781700000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const existing = await queryRunner.query(
      `SELECT "connectorId" FROM connectors WHERE vendor = $1`,
      ['mcp'],
    );
    if (existing.length > 0) return;

    await queryRunner.query(
      `INSERT INTO connectors (
        "connectorId", vendor, "displayName", category, icon,
        "authType", "allowedAuthTypes", status, "docsUrl",
        "createdDate", "updatedDate"
      ) VALUES (
        gen_random_uuid(), $1, $2, $3, $4,
        $5, $6, $7, $8,
        NOW(), NOW()
      )`,
      [
        'mcp',
        'MCP Server',
        'DEVTOOLS',
        'server',
        'BEARER',
        '{BEARER,NONE}',
        'BETA',
        null,
      ],
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DELETE FROM connectors WHERE vendor = $1`, ['mcp']);
  }
}
