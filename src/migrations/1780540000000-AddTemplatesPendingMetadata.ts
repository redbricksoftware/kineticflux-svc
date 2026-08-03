import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * SVC-SEC-242 (W10.1) — staging slot for a community-template update's
 * METADATA, the companion to the existing `pendingNodes` / `pendingEdges` /
 * `pendingScanVerdict` / `pendingReviewStatus` columns.
 *
 * Only the GRAPH was staged before this: a `publishUpdate` on a LIVE row wrote
 * the new name/description/icon/gradient/attribution straight onto the live
 * entity, so they entered the cross-org catalog IMMEDIATELY, ahead of the async
 * scan — and if the scan later FLAGGED the update or a moderator REJECTED it,
 * only the pending graph columns were cleared, leaving the unreviewed text live
 * with a full SUSPEND as the only remedy.
 *
 * One jsonb column rather than five nullable scalars: this is a staging buffer
 * written and cleared as a UNIT and never queried by field, so per-column
 * lifecycle would encode a distinction that does not exist and offer five ways
 * to end up half-cleared. Shape is `@kineticflux/shared-dto`'s
 * `PendingTemplateMetadata`; the entity column is `Template.pendingMetadata`.
 *
 * Nullable with no default — NULL means "no update staged", which is the state
 * every existing row is already in, so no backfill is needed.
 */
export class AddTemplatesPendingMetadata1780540000000 implements MigrationInterface {
  name = 'AddTemplatesPendingMetadata1780540000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "templates" ADD COLUMN "pendingMetadata" jsonb`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "templates" DROP COLUMN "pendingMetadata"`);
  }
}
