import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * proservicequ-1-1: back the "one active pro-service quote per flow" invariant
 * with a DB-level constraint.
 *
 * `ProServiceQuoteService.submit()` gated on `flows.proServiceQuoteActive` read
 * from the READ REPLICA, outside the write transaction, then unconditionally
 * inserted the quote and set the flag — a pure TOCTOU race. Two concurrent
 * submits for the same flow both observed `false` and both created an OPEN
 * quote; closing either one cleared the shared flag while the other stayed
 * OPEN, leaving the flow simultaneously "has an open quote" and "free to
 * request another".
 *
 * The authoritative fix is the conditional `UPDATE ... WHERE
 * proServiceQuoteActive = false` claim now performed inside submit()'s
 * transaction (the flow row's write lock serialises concurrent submits). This
 * index is belt-and-braces for the case that fix cannot reach: rows where the
 * flag itself has already drifted out of sync with the quote table — which is
 * exactly the state the old bug produced. submit() maps the resulting 23505 to
 * the SAME ActiveRequestError its pre-check throws, so the caller still sees
 * 409 `ps_request_active`, never a 500.
 *
 * Predicate: `status <> 'CLOSED'`. CLOSED is the only terminal state in
 * `state-machine.ts` (`OPEN → {IN_PROGRESS, CLOSED}`, `IN_PROGRESS → {CLOSED}`,
 * `CLOSED → {}`) and the only one that clears `proServiceQuoteActive`, so OPEN
 * and IN_PROGRESS both count as active and both participate in the constraint.
 * `flowId` is nullable and Postgres treats NULLs as distinct in a unique index,
 * so flow-less quotes (the admin test-webhook shape) are unconstrained — which
 * is correct, the invariant is per-FLOW.
 *
 * CONCURRENTLY requires running outside a transaction (Postgres restriction);
 * TypeORM's `transaction = false` runs up() without BEGIN/COMMIT, so each
 * statement auto-commits on its own — matches the precedent in
 * AddAgentsOrgActivePendingUniqueIndex1780510000000, which closed the
 * structurally identical one-agent-per-org TOCTOU.
 */
export class AddProServiceQuotesFlowActiveUniqueIndex1780570000000 implements MigrationInterface {
  name = 'AddProServiceQuotesFlowActiveUniqueIndex1780570000000';

  // CONCURRENTLY requires running outside a transaction (Postgres restriction).
  transaction = false;

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Step 1 (dedup): a partial unique index cannot be created while rows
    // already violate it. Any duplicates present are precisely the artefact of
    // the race described above, so resolve them deterministically: per flow,
    // KEEP one active quote and CLOSE the rest.
    //
    // Which one to keep: prefer an IN_PROGRESS quote (an admin has already
    // started work on it — closing that would destroy real state), then the
    // OLDEST remaining by id (uuidv7 is time-ordered, so lowest id == first
    // submitted == the one the requester was told was accepted; the later
    // duplicate is the race artefact). Deleting is not an option — the losers
    // may already carry admin/org notes, and `closedBy`/`closeReason` are how
    // an operator would resolve this by hand anyway.
    await queryRunner.query(`
      WITH ranked AS (
        SELECT "id",
               ROW_NUMBER() OVER (
                 PARTITION BY "flowId"
                 ORDER BY ("status" = 'IN_PROGRESS') DESC, "id" ASC
               ) AS rn
        FROM "pro_service_quotes"
        WHERE "flowId" IS NOT NULL AND "status" <> 'CLOSED'
      )
      UPDATE "pro_service_quotes" q
      SET "status" = 'CLOSED',
          "closedAt" = now(),
          "closeReason" = 'REJECTED_BY_ADMIN'
      FROM ranked
      WHERE q."id" = ranked."id" AND ranked.rn > 1
    `);

    // Step 2 (heal the flag): with duplicates resolved, make
    // flows.proServiceQuoteActive agree with the quote table. Both directions
    // of drift are reachable from the old bug — a flow left flagged with no
    // active quote could never request another one, and a flow left unflagged
    // with an active quote would let a caller start a second. Idempotent: it
    // only ever writes the value the quote rows already imply.
    await queryRunner.query(`
      UPDATE "flows" f
      SET "proServiceQuoteActive" = active.exists
      FROM (
        SELECT f2."flowId" AS "flowId",
               EXISTS (
                 SELECT 1 FROM "pro_service_quotes" q
                 WHERE q."flowId" = f2."flowId" AND q."status" <> 'CLOSED'
               ) AS exists
        FROM "flows" f2
      ) AS active
      WHERE f."flowId" = active."flowId" AND f."proServiceQuoteActive" IS DISTINCT FROM active.exists
    `);

    // Step 3: the constraint itself.
    await queryRunner.query(`
      CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "UQ_pro_service_quotes_flow_active"
        ON "pro_service_quotes" ("flowId")
        WHERE "status" <> 'CLOSED'
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Plain DROP INDEX (no CONCURRENTLY): migration:revert wraps down() in a
    // transaction and Postgres rejects CONCURRENTLY inside one (25001).
    await queryRunner.query(`DROP INDEX IF EXISTS "UQ_pro_service_quotes_flow_active"`);
    // The dedup closes and the flag heal are intentionally NOT reversed: there
    // is no record of which rows up() closed versus which were already CLOSED,
    // and re-opening a quote (or re-desynchronising a flag) would resurrect the
    // exact broken state this migration exists to remove. down() only drops the
    // constraint.
  }
}
