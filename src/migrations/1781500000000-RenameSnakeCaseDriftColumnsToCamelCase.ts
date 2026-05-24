import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Reconciles 8 columns that were created with snake_case names in earlier
 * migrations but whose shared-dto entity properties are camelCase with no
 * @Column({ name: ... }) override. TypeORM's default naming strategy uses
 * the property name as-is, so SELECT/UPDATE statements expect the camelCase
 * spelling and fail against the migration's snake_case column.
 *
 * Each rename is gated on information_schema, so this migration is a no-op
 * on dev DBs where the columns were already manually renamed during the
 * 2026-05-24 webhook-deliverability ship.
 *
 * Affected migrations:
 *   - 1748131200000-AddFlowRunRescueAttempt
 *   - 1748131300000-AddOutboundWebhookFields
 *   - 1779622610000-AddVertexPayloadColumnsAndPlatformSettings
 */
export class RenameSnakeCaseDriftColumnsToCamelCase1781500000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    const renames: Array<{ table: string; from: string; to: string }> = [
      { table: 'flow_runs', from: 'rescue_attempt', to: 'rescueAttempt' },
      { table: 'flows', from: 'webhook_url', to: 'webhookUrl' },
      { table: 'flows', from: 'webhook_secret_ref_id', to: 'webhookSecretRefId' },
      { table: 'flow_run_vertex_results', from: 'input_payload', to: 'inputPayload' },
      { table: 'flow_run_vertex_results', from: 'output_payload', to: 'outputPayload' },
      { table: 'flow_run_vertex_results', from: 'payload_purged_at', to: 'payloadPurgedAt' },
      { table: 'platform_settings', from: 'updated_at', to: 'updatedAt' },
      { table: 'platform_settings', from: 'updated_by', to: 'updatedBy' },
    ];

    for (const r of renames) {
      await queryRunner.query(`
        DO $$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = current_schema()
              AND table_name = '${r.table}'
              AND column_name = '${r.from}'
          ) AND NOT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = current_schema()
              AND table_name = '${r.table}'
              AND column_name = '${r.to}'
          ) THEN
            EXECUTE 'ALTER TABLE "${r.table}" RENAME COLUMN "${r.from}" TO "${r.to}"';
          END IF;
        END
        $$;
      `);
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const reverts: Array<{ table: string; from: string; to: string }> = [
      { table: 'platform_settings', from: 'updatedBy', to: 'updated_by' },
      { table: 'platform_settings', from: 'updatedAt', to: 'updated_at' },
      { table: 'flow_run_vertex_results', from: 'payloadPurgedAt', to: 'payload_purged_at' },
      { table: 'flow_run_vertex_results', from: 'outputPayload', to: 'output_payload' },
      { table: 'flow_run_vertex_results', from: 'inputPayload', to: 'input_payload' },
      { table: 'flows', from: 'webhookSecretRefId', to: 'webhook_secret_ref_id' },
      { table: 'flows', from: 'webhookUrl', to: 'webhook_url' },
      { table: 'flow_runs', from: 'rescueAttempt', to: 'rescue_attempt' },
    ];

    for (const r of reverts) {
      await queryRunner.query(`
        DO $$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = current_schema()
              AND table_name = '${r.table}'
              AND column_name = '${r.from}'
          ) AND NOT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = current_schema()
              AND table_name = '${r.table}'
              AND column_name = '${r.to}'
          ) THEN
            EXECUTE 'ALTER TABLE "${r.table}" RENAME COLUMN "${r.from}" TO "${r.to}"';
          END IF;
        END
        $$;
      `);
    }
  }
}
