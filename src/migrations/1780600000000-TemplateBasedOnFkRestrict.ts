import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * roulette 2026-08-15 templateserv-1-2 — flip flows.basedOnTemplateId's FK from
 * ON DELETE SET NULL to ON DELETE RESTRICT.
 *
 * `TemplateService.delete()` treats "a template referenced by a flow cannot be
 * hard-deleted" as a hard rule (it refuses with a 409). But the pre-delete check
 * (SELECT referencing flows) cannot close the check→delete window: a plain read —
 * even the old `FOR SHARE` — takes no gap/predicate lock in Postgres, so a flow
 * INSERTed after the check would, under ON DELETE SET NULL, have its
 * `basedOnTemplateId` silently nulled by the delete instead of blocking it — the
 * exact 409 the service intends never fires and lineage is lost.
 *
 * RESTRICT makes the invariant atomic and schema-enforced: the DELETE fails with a
 * 23503 foreign-key violation whenever ANY referencing flow exists at delete time,
 * which the service catches and translates to the same 409. This is safe because
 * `TemplateService.delete()` is the ONLY path that hard-deletes a template
 * (`templates` is otherwise soft-deleted via @DeleteDateColumn, and no
 * organization/parent FK cascades into it), so no legitimate operation relied on
 * SET NULL to orphan a referenced flow.
 *
 * NB: the shared-dto `Flow` entity metadata still declares `onDelete: 'SET NULL'`.
 * That metadata is inert in svc (synchronize:false + `migration:generate`
 * disabled), so it has no runtime/CI effect here; aligning it to 'RESTRICT' is a
 * tracked, metadata-only cross-repo follow-up.
 *
 * FORWARD-ONLY: down() restores SET NULL. Pre-launch, migrations are resettable.
 */
export class TemplateBasedOnFkRestrict1780600000000 implements MigrationInterface {
  private static readonly FK = 'FK_f221fe8206fd323ccf7d2d30aae';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE public.flows DROP CONSTRAINT IF EXISTS "${TemplateBasedOnFkRestrict1780600000000.FK}"`);
    await queryRunner.query(`ALTER TABLE public.flows ADD CONSTRAINT "${TemplateBasedOnFkRestrict1780600000000.FK}" FOREIGN KEY ("basedOnTemplateId") REFERENCES public.templates("templateId") ON DELETE RESTRICT`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE public.flows DROP CONSTRAINT IF EXISTS "${TemplateBasedOnFkRestrict1780600000000.FK}"`);
    await queryRunner.query(`ALTER TABLE public.flows ADD CONSTRAINT "${TemplateBasedOnFkRestrict1780600000000.FK}" FOREIGN KEY ("basedOnTemplateId") REFERENCES public.templates("templateId") ON DELETE SET NULL`);
  }
}
