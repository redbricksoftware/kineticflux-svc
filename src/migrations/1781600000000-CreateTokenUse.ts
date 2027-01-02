import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Totals of the tokens that each organization uses, by day and model, see `TokenUseDay`.
 *
 * They start with what svc has stored so far: the results of steps, usage that came without a model,
 * answers of the assistant, and diagnoses. Nothing was stored here of titles, proposals for a step,
 * quotes and the screening of templates, so those count from now on. The results of a step that used
 * several models name none of them, so their model is unknown.
 */
export class CreateTokenUse1781600000000 implements MigrationInterface {
  name = 'CreateTokenUse1781600000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "token_use_days" (
        "organizationId" uuid NOT NULL,
        "day" date NOT NULL,
        "vendor" text NOT NULL,
        "model" text NOT NULL,
        "inputTokens" bigint NOT NULL DEFAULT 0,
        "outputTokens" bigint NOT NULL DEFAULT 0,
        "cacheReadTokens" bigint NOT NULL DEFAULT 0,
        "cacheWriteTokens" bigint NOT NULL DEFAULT 0,
        "calls" bigint NOT NULL DEFAULT 0,
        CONSTRAINT "pk_token_use_days" PRIMARY KEY ("organizationId", "day", "vendor", "model")
      );
      CREATE TABLE "token_use_counted" (
        "key" bytea NOT NULL,
        "countedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "pk_token_use_counted" PRIMARY KEY ("key")
      );
      CREATE INDEX "idx_token_use_counted_at" ON "token_use_counted" ("countedAt")`);

    await queryRunner.query(`
      INSERT INTO "token_use_days" ("organizationId", "day", "vendor", "model", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "calls")
      SELECT "organizationId", ("at" AT TIME ZONE 'UTC')::date,
             CASE "vendor" WHEN 'gemini' THEN 'google' WHEN 'vertex-ai' THEN 'google' ELSE COALESCE(NULLIF(left(btrim("vendor"), 200), ''), 'unknown') END,
             COALESCE(NULLIF(left(btrim("model"), 200), ''), 'unknown'),
             SUM("input"), SUM("output"), SUM("cacheRead"), SUM("cacheWrite"), SUM("calls")
        FROM (
          SELECT "organizationId", COALESCE("usageOccurredAt", "createdAt") AS "at",
                 CASE WHEN "providerSource" = 'KF_TIER' THEN 'kf-tier' ELSE "providerSlug" END AS "vendor",
                 CASE WHEN "providerSource" = 'KF_TIER' THEN "tierKey" ELSE "modelSlug" END AS "model",
                 "inputTokens" AS "input", "outputTokens" AS "output", "cacheReadTokens" AS "cacheRead", "cacheCreationTokens" AS "cacheWrite", GREATEST("recordCount", 1) AS "calls"
            FROM "flow_run_vertex_results"
          UNION ALL
          SELECT "organizationId", "occurredAt", NULL, NULL, "inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens", 1
            FROM "dropped_llm_usage_records" WHERE "source" = 'RUNNER_DROP'
          UNION ALL
          SELECT "organizationId", "createdAt", ${vendorOf('"modelId"')}, "modelId", COALESCE("inputTokens", 0), COALESCE("outputTokens", 0), COALESCE("cacheReadTokens", 0), COALESCE("cacheCreationTokens", 0), 1
            FROM "assist_messages"
          UNION ALL
          SELECT "organizationId", "createdDate", ${vendorOf('"model"')}, "model", COALESCE("inputTokens", 0), COALESCE("outputTokens", 0), 0, 0, 1
            FROM "flow_diagnoses"
        ) AS "stored"
       WHERE "input" + "output" + "cacheRead" + "cacheWrite" > 0
       GROUP BY 1, 2, 3, 4`);

    // An event whose row is there can still be delivered once more. The same key as in TokenUseService.count.
    await queryRunner.query(`
      INSERT INTO "token_use_counted" ("key")
      SELECT sha256(convert_to("organizationId" || ':' || "flowRunId" || ':' || "vertexId" || ':' || "seq", 'UTF8'))
        FROM "flow_run_vertex_results", unnest("appliedEventSeqs") AS "seq"
       WHERE COALESCE("updatedAt", "createdAt") > now() - interval '90 days'
      ON CONFLICT DO NOTHING`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "token_use_counted"; DROP TABLE "token_use_days"`);
  }
}

/** Assistant and diagnosis stored only the model. */
const vendorOf = (model: string): string => `CASE WHEN ${model} LIKE 'claude-%' THEN 'anthropic' WHEN ${model} LIKE 'gpt-%' THEN 'openai' END`;
