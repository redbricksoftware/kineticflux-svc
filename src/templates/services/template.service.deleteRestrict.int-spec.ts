import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { DataSource, Repository } from 'typeorm';
import { Category, Flow, FlowVersion, PermissionENUM, Template, TemplateScopeENUM, TemplateStatusENUM } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../app.module.js';
import { MIGRATIONS } from '../../migrations/index.js';
import { installMissingOrgFilterGuard } from '../../assist/guards/missing-org-filter.guard.js';
import { TemplateService, type TemplateCaller } from './template.service.js';

/**
 * Real-Postgres proof that `flows.basedOnTemplateId` is now ON DELETE RESTRICT
 * (migration 1780600000000) and that `TemplateService.delete()` therefore refuses
 * to hard-delete a referenced template — closing the check→delete TOCTOU that the
 * previous ON DELETE SET NULL left open (roulette templateserv-1-2).
 *
 * Runs against an ISOLATED throwaway database (migrated from scratch) so the FK
 * flip never touches the shared `kineticflux_svc_test` DB that other suites — and
 * concurrent sessions — depend on. Run via `npm run test:int`.
 */
describe('TemplateService — referenced-template delete is blocked by ON DELETE RESTRICT (real DB)', () => {
  const FK = 'FK_f221fe8206fd323ccf7d2d30aae';
  const dbName = `kfsvc_restrict_${randomUUID().replace(/-/g, '')}`.slice(0, 60);

  let adminDs: DataSource;
  let dataSource: DataSource;
  let templateRepo: Repository<Template>;
  let service: TemplateService;

  const platformAdmin: TemplateCaller = {
    userId: randomUUID(),
    actingUserId: randomUUID(),
    hasPlatformPermission: (p: PermissionENUM) => p === PermissionENUM.PLATFORM_ADMIN,
    hasOrgRole: () => false,
    mayEditFlowsOf: () => true,
    membershipOrgIds: [],
  };

  const pg = {
    type: 'postgres' as const,
    host: process.env.DB_HOST ?? 'localhost',
    port: Number(process.env.DB_PORT ?? 5432),
    username: process.env.DB_USER ?? 'postgres',
    password: process.env.DB_PASSWORD ?? 'postgres',
  };

  beforeAll(async () => {
    adminDs = new DataSource({ ...pg, database: 'postgres', logging: false });
    await adminDs.initialize();
    await adminDs.query(`DROP DATABASE IF EXISTS "${dbName}"`);
    await adminDs.query(`CREATE DATABASE "${dbName}"`);

    dataSource = new DataSource({ ...pg, database: dbName, entities: ENTITIES, migrations: MIGRATIONS, migrationsRun: false, synchronize: false, logging: false });
    await dataSource.initialize();
    await dataSource.runMigrations({ transaction: 'each' });

    templateRepo = dataSource.getRepository(Template);
    const events = { sendMessage: jest.fn().mockResolvedValue(undefined) };
    service = new TemplateService(templateRepo, templateRepo, dataSource.getRepository(Flow), dataSource.getRepository(FlowVersion), dataSource.getRepository(Category), dataSource, events as never);
  }, 120000);

  afterAll(async () => {
    if (dataSource?.isInitialized) await dataSource.destroy();
    if (adminDs?.isInitialized) {
      await adminDs.query(`DROP DATABASE IF EXISTS "${dbName}"`);
      await adminDs.destroy();
    }
  });

  async function seedOrg(): Promise<string> {
    const orgId = randomUUID();
    await dataSource.query(`INSERT INTO public.organizations ("organizationId", name, slug) VALUES ($1, $2, $3)`, [orgId, `org-${orgId}`, `slug-${orgId}`]);
    return orgId;
  }

  async function seedTemplate(): Promise<Template> {
    return templateRepo.save(
      templateRepo.create({
        templateId: randomUUID(),
        scope: TemplateScopeENUM.PLATFORM,
        organizationId: null,
        name: `tpl-${randomUUID()}`,
        status: TemplateStatusENUM.ACTIVE,
        nodes: [],
        edges: [],
        createdBy: platformAdmin.userId,
        updatedBy: platformAdmin.userId,
      }),
    );
  }

  async function seedFlowReferencing(templateId: string, orgId: string): Promise<string> {
    const flowId = randomUUID();
    await dataSource.query(`INSERT INTO public.flows ("flowId", "organizationId", name, "basedOnTemplateId") VALUES ($1, $2, $3, $4)`, [flowId, orgId, `flow-${flowId}`, templateId]);
    return flowId;
  }

  it('the migration flipped the FK to ON DELETE RESTRICT (pg_constraint.confdeltype = r)', async () => {
    const rows: Array<{ confdeltype: string }> = await dataSource.query(`SELECT confdeltype FROM pg_constraint WHERE conname = $1`, [FK]);
    expect(rows).toHaveLength(1);
    // 'r' = RESTRICT, 'n' = SET NULL (the pre-migration value).
    expect(rows[0].confdeltype).toBe('r');
  });

  it('a raw DELETE of a referenced template is BLOCKED by the FK (23503), and the flow keeps its lineage', async () => {
    const orgId = await seedOrg();
    const tpl = await seedTemplate();
    const flowId = await seedFlowReferencing(tpl.templateId, orgId);

    // Under the old SET NULL this DELETE would SUCCEED and null the flow's lineage.
    // Under RESTRICT Postgres raises restrict_violation (SQLSTATE 23001).
    await expect(dataSource.query(`DELETE FROM public.templates WHERE "templateId" = $1`, [tpl.templateId])).rejects.toMatchObject({ code: '23001' });

    const lineage: Array<{ basedOnTemplateId: string | null }> = await dataSource.query(`SELECT "basedOnTemplateId" FROM public.flows WHERE "flowId" = $1`, [flowId]);
    expect(lineage[0].basedOnTemplateId).toBe(tpl.templateId); // lineage preserved, NOT nulled
    const still = await templateRepo.findOne({ where: { templateId: tpl.templateId } });
    expect(still).not.toBeNull(); // template NOT deleted
  });

  it('service.delete() refuses a referenced template with a 409 that names the referencing flow', async () => {
    const orgId = await seedOrg();
    const tpl = await seedTemplate();
    const flowId = await seedFlowReferencing(tpl.templateId, orgId);

    await expect(service.delete(tpl.templateId, platformAdmin)).rejects.toBeInstanceOf(ConflictException);

    // And it did not slip through: the template still exists.
    const still = await templateRepo.findOne({ where: { templateId: tpl.templateId } });
    expect(still).not.toBeNull();
    // Sanity: the referencing flow is the one we seeded.
    const counted: Array<{ cnt: number }> = await dataSource.query(`SELECT COUNT(*)::int AS cnt FROM public.flows WHERE "flowId" = $1 AND "basedOnTemplateId" = $2`, [flowId, tpl.templateId]);
    expect(counted[0].cnt).toBe(1);
  });

  it('service.delete() is not held up by flows that nobody can open: deleted ones and those of test runs (svc-108-01, svc-108-02)', async () => {
    // As main.ts does outside production.
    installMissingOrgFilterGuard(dataSource);
    const orgId = await seedOrg();
    const tpl = await seedTemplate();
    const deleted = await seedFlowReferencing(tpl.templateId, orgId);
    const tested = await seedFlowReferencing(tpl.templateId, orgId);
    await dataSource.query('UPDATE public.flows SET "deletedDate" = now() WHERE "organizationId" = $2 AND "flowId" = $1', [deleted, orgId]);
    await dataSource.query('UPDATE public.flows SET "isEphemeralTestRun" = true WHERE "organizationId" = $2 AND "flowId" = $1', [tested, orgId]);

    const used = await seedFlowReferencing(tpl.templateId, orgId);
    await expect(service.delete(tpl.templateId, platformAdmin)).rejects.toMatchObject({ response: { referencingFlowIds: [used] } });
    const lineage = () => dataSource.query('SELECT "basedOnTemplateId" FROM public.flows WHERE "organizationId" = $2 AND "flowId" = ANY($1)', [[deleted, tested], orgId]);
    expect(await lineage()).toEqual(Array(2).fill({ basedOnTemplateId: tpl.templateId }));

    await dataSource.query('UPDATE public.flows SET "deletedDate" = now() WHERE "organizationId" = $2 AND "flowId" = $1', [used, orgId]);
    await service.delete(tpl.templateId, platformAdmin);
    expect(await templateRepo.existsBy({ templateId: tpl.templateId })).toBe(false);
    expect(await lineage()).toEqual(Array(2).fill({ basedOnTemplateId: null }));
  });

  it('service.delete() TRANSLATES the real RESTRICT violation to a 409 when a flow races in after the pre-check', async () => {
    const orgId = await seedOrg();
    const tpl = await seedTemplate();

    // Model the check→delete race at the REAL DB: the pre-check reads an empty
    // referencing set, but a flow commits before the DELETE — so the DELETE hits
    // ON DELETE RESTRICT (23001). The service must catch that and surface the same
    // 409, not a raw 500. (This is the path the pre-check can never cover.)
    const emProto = Object.getPrototypeOf(dataSource.manager) as { find: (...a: unknown[]) => Promise<unknown> };
    const spy = jest.spyOn(emProto, 'find').mockImplementationOnce(async () => {
      await seedFlowReferencing(tpl.templateId, orgId); // a flow races in AFTER the "read"
      return []; // ...but the pre-check saw nothing
    });

    try {
      await expect(service.delete(tpl.templateId, platformAdmin)).rejects.toBeInstanceOf(ConflictException);
    } finally {
      spy.mockRestore();
    }

    const still = await templateRepo.findOne({ where: { templateId: tpl.templateId } });
    expect(still).not.toBeNull(); // RESTRICT held; the template was NOT deleted
  });

  it('service.delete() succeeds for an UNreferenced template', async () => {
    const tpl = await seedTemplate();
    await service.delete(tpl.templateId, platformAdmin);
    const gone = await templateRepo.findOne({ where: { templateId: tpl.templateId } });
    expect(gone).toBeNull();
  });
});
