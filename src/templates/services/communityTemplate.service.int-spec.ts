import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { DataSource, Repository } from 'typeorm';
import {
  Category,
  Flow,
  type FlowGraph,
  type FlowNode,
  FlowVersion,
  Organization,
  PermissionENUM,
  type RoleENUM,
  RunPriorityTierENUM,
  Template,
  TemplateAttributionENUM,
  TemplateRating,
  TemplateReviewStatusENUM,
  TemplateScopeENUM,
  TemplateStatusENUM,
  User,
} from '@kineticflux/shared-dto';
import { ENTITIES } from '../../app.module.js';
import { CommunityTemplateService } from './communityTemplate.service.js';
import type { TemplateCaller } from './template.service.js';

/**
 * Real-Postgres proofs for the CommunityTemplateService hardening batch (roulette
 * F1-F4). A mocked-repo unit spec cannot catch any of these — each depends on the
 * REAL `UPDATE ... SET`/`RETURNING`, the REAL to-many category join, or the REAL
 * timestamptz microsecond resolution. Run via `npm run test:int`.
 *
 *  - F1: archive() must NOT clobber a concurrently-committed scan/review promote
 *        (the old full-entity save() re-wrote every column of the findOne snapshot).
 *  - F2: the catalog category hydration must still populate `categories` while
 *        NOT re-fetching the page rows' heavy jsonb columns.
 *  - F3: the keyset cursor must preserve microsecond precision, so two rows that
 *        share a millisecond but differ by a microsecond both appear across a page
 *        boundary (ms-truncation would skip the older one).
 *  - F4: publishUpdate() must return the DB-persisted updatedAt/lockVersion
 *        (read-your-writes), not the pre-update in-memory snapshot.
 */
describe('CommunityTemplateService — real-DB hardening (F1-F4)', () => {
  const NAME_PREFIX = 'commtpl-int-';
  const OLD_GRAPH = [{ id: 'n-old' }] as unknown as FlowNode[];
  const SCAN_GRAPH = [{ id: 'n-scan-promoted-by-concurrent-worker' }] as unknown as FlowNode[];

  const capturedQueries: string[] = [];
  // Fully-custom Logger (not AbstractLogger) → QueryRunner calls logQuery for
  // EVERY query unconditionally, letting F2 inspect the generated SQL.
  const captureLogger = {
    logQuery: (q: string) => {
      capturedQueries.push(q);
    },
    logQueryError: () => {},
    logQuerySlow: () => {},
    logSchemaBuild: () => {},
    logMigration: () => {},
    log: () => {},
  };

  let dataSource: DataSource;
  let templateRepo: Repository<Template>;
  let orgRepo: Repository<Organization>;
  let categoryRepo: Repository<Category>;
  let flowRepo: Repository<Flow>;
  let flowVersionRepo: Repository<FlowVersion>;
  let userRepo: Repository<User>;
  let service: CommunityTemplateService;
  let events: { sendMessage: jest.Mock };
  let seedUserId: string;
  const seededOrgIds: string[] = [];

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USER ?? 'postgres',
      password: process.env.DB_PASSWORD ?? 'postgres',
      database: process.env.DB_NAME ?? 'kineticflux_svc_test',
      entities: ENTITIES,
      synchronize: false,
      logging: false,
      logger: captureLogger,
    });
    await dataSource.initialize();
    templateRepo = dataSource.getRepository(Template);
    orgRepo = dataSource.getRepository(Organization);
    categoryRepo = dataSource.getRepository(Category);
    flowRepo = dataSource.getRepository(Flow);
    flowVersionRepo = dataSource.getRepository(FlowVersion);
    userRepo = dataSource.getRepository(User);
    await cleanup();

    const seedUser = await userRepo.save(
      userRepo.create({
        emailOrUserName: `${NAME_PREFIX}${randomUUID()}@int.test`,
        name: `${NAME_PREFIX}seed`,
        isAccountActive: true,
        tokenVersion: 1,
      }) as Partial<User>,
    );
    seedUserId = seedUser.userId;

    events = { sendMessage: jest.fn().mockResolvedValue(undefined) };
    // read == write == the same connection (read-your-writes trivially satisfied
    // at the connection level — F4 asserts read-your-writes at the RETURNING level).
    service = new CommunityTemplateService(templateRepo, templateRepo, flowRepo, flowVersionRepo, categoryRepo, dataSource.getRepository(TemplateRating), dataSource, events as never);
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await cleanup();
      await dataSource.destroy();
    }
  });

  async function cleanup(): Promise<void> {
    await templateRepo
      .createQueryBuilder()
      .delete()
      .from(Template)
      .where('name LIKE :p', { p: `${NAME_PREFIX}%` })
      .execute();
    // Null the circular Flow ↔ FlowVersion pointers before deleting versions.
    for (const orgId of seededOrgIds) {
      await flowRepo.update({ organizationId: orgId }, { publishedVersionId: null, draftVersionId: null });
      await flowVersionRepo.delete({ organizationId: orgId });
      await flowRepo.delete({ organizationId: orgId });
      await orgRepo.delete({ organizationId: orgId });
    }
    seededOrgIds.length = 0;
    await categoryRepo
      .createQueryBuilder()
      .delete()
      .from(Category)
      .where('name LIKE :p', { p: `${NAME_PREFIX}%` })
      .execute();
    await userRepo
      .createQueryBuilder()
      .delete()
      .from(User)
      .where('name = :n', { n: `${NAME_PREFIX}seed` })
      .execute();
  }

  async function seedOrg(): Promise<Organization> {
    const stamp = randomUUID();
    const org = await orgRepo.save(
      orgRepo.create({
        name: `${NAME_PREFIX}${stamp}`,
        slug: `${NAME_PREFIX}${stamp}`.slice(0, 60),
        isActive: true,
        runsMaxConcurrent: 5,
        runsPriorityTier: RunPriorityTierENUM.DEFAULT,
      }),
    );
    seededOrgIds.push(org.organizationId);
    return org;
  }

  async function seedCommunityTemplate(orgId: string, overrides: Partial<Template> = {}): Promise<Template> {
    return templateRepo.save(
      templateRepo.create({
        scope: TemplateScopeENUM.COMMUNITY,
        organizationId: orgId,
        name: `${NAME_PREFIX}${randomUUID()}`,
        status: TemplateStatusENUM.ACTIVE,
        reviewStatus: TemplateReviewStatusENUM.LIVE,
        attribution: TemplateAttributionENUM.ANONYMOUS,
        nodes: OLD_GRAPH,
        edges: [],
        createdBy: seedUserId,
        publishedByUserId: seedUserId,
        ...overrides,
      }),
    );
  }

  /** Seed a source Flow + published FlowVersion carrying `graph`, for publishUpdate. */
  async function seedFlow(orgId: string, graph: FlowGraph): Promise<Flow> {
    const flow = await flowRepo.save(flowRepo.create({ organizationId: orgId, name: `${NAME_PREFIX}flow`, isActive: true }));
    const v1 = await flowVersionRepo.save(
      flowVersionRepo.create({
        organizationId: orgId,
        flowId: flow.flowId,
        versionNumber: 1,
        data: graph,
        publishedAt: new Date(),
        createdByUserId: seedUserId,
      }),
    );
    await flowRepo.update({ flowId: flow.flowId }, { publishedVersionId: v1.flowVersionId, draftVersionId: v1.flowVersionId });
    flow.publishedVersionId = v1.flowVersionId;
    return flow;
  }

  function caller(orgId: string): TemplateCaller {
    return {
      userId: seedUserId,
      actingUserId: seedUserId,
      hasPlatformPermission: (_p: PermissionENUM) => false,
      hasOrgRole: (_o: string, _r: RoleENUM[]) => false,
      mayEditFlowsOf: () => true,
      membershipOrgIds: [orgId],
    };
  }

  /**
   * Point the write-repo `findOne` (the mutation's initial load) at a STALE
   * snapshot ONCE, then let every later call hit the real row. Mirrors the
   * sibling template.service.noClobber.int-spec harness.
   */
  function withStaleLoad(stale: Template): jest.SpyInstance {
    const real = templateRepo.findOne.bind(templateRepo);
    return jest
      .spyOn(templateRepo, 'findOne')
      .mockImplementationOnce(() => Promise.resolve(stale))
      .mockImplementation((opts) => real(opts));
  }

  // ─── F1: archive() lost-update no-clobber ──────────────────────────────────

  it('F1: archive() does NOT clobber a concurrent scan/review promote (reviewStatus + pendingNodes survive)', async () => {
    const org = await seedOrg();
    const seeded = await seedCommunityTemplate(org.organizationId, { reviewStatus: TemplateReviewStatusENUM.LIVE, pendingNodes: null });
    // The mutation loads a STALE snapshot (pre-scan: LIVE, no pending graph)…
    const stale = { ...seeded, categories: [] } as Template;
    const spy = withStaleLoad(stale);
    // …while a concurrent scan worker promotes the pending graph + flips reviewStatus.
    await dataSource.query('UPDATE public.templates SET "reviewStatus" = $1, "pendingNodes" = $2::jsonb WHERE "templateId" = $3', [TemplateReviewStatusENUM.SCANNING, JSON.stringify(SCAN_GRAPH), seeded.templateId]);
    try {
      await service.archive(org.organizationId, seedUserId, seeded.templateId);
    } finally {
      spy.mockRestore();
    }

    const persisted = await templateRepo.findOneByOrFail({ templateId: seeded.templateId });
    expect(persisted.status).toBe(TemplateStatusENUM.ARCHIVED); // the archive applied
    // The concurrent scan columns SURVIVED — a full-entity save() would have
    // reverted them to the stale snapshot (LIVE / null).
    expect(persisted.reviewStatus).toBe(TemplateReviewStatusENUM.SCANNING);
    expect(persisted.pendingNodes).toEqual(SCAN_GRAPH);
    expect(events.sendMessage).toHaveBeenCalled();
  });

  // ─── F2: category hydration keeps categories, drops jsonb ──────────────────

  it('F2: listCommunity hydrates categories WITHOUT re-fetching the page rows jsonb columns', async () => {
    const org = await seedOrg();
    const cat = await categoryRepo.save(categoryRepo.create({ name: `${NAME_PREFIX}${randomUUID()}`, icon: 'tag', color: 'BLUE' }));
    // A heavy graph so a full-row re-fetch would be obviously wasteful.
    const bigNodes = [{ id: 'big', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'echo', blob: 'x'.repeat(4096) } }] as unknown as FlowNode[];
    const tpl = await seedCommunityTemplate(org.organizationId, { reviewStatus: TemplateReviewStatusENUM.LIVE, nodes: bigNodes, categories: [cat] });

    capturedQueries.length = 0;
    const res = await service.listCommunity(org.organizationId, caller(org.organizationId), 30);

    // Behavioral preservation: the select-restricted hydration STILL populates categories.
    const item = res.items.find((i) => i.templateId === tpl.templateId);
    expect(item).toBeDefined();
    expect(item!.categories.map((c) => c.categoryId)).toEqual([cat.categoryId]);

    // The category-hydration query is the only one that joins `template_categories`;
    // with the root select restricted to templateId it must NOT select the jsonb
    // `nodes` column that the paginated entities already carry.
    const hydrationQueries = capturedQueries.filter((q) => q.includes('template_categories'));
    expect(hydrationQueries.length).toBeGreaterThan(0);
    expect(hydrationQueries.every((q) => !q.toLowerCase().includes('"nodes"'))).toBe(true);
  });

  // ─── F3: keyset cursor preserves microseconds ──────────────────────────────

  it('F3: two rows sharing a millisecond but differing by a microsecond BOTH appear across the page boundary', async () => {
    const org = await seedOrg();
    const older = await seedCommunityTemplate(org.organizationId, { reviewStatus: TemplateReviewStatusENUM.LIVE });
    const newer = await seedCommunityTemplate(org.organizationId, { reviewStatus: TemplateReviewStatusENUM.LIVE });
    // listCommunity is a GLOBAL cross-org feed (the org param only gates
    // membership), so a fresh org does NOT isolate these two rows. Park them in
    // the far future so they are the two globally-NEWEST LIVE rows (every real
    // row is ≤ now ≪ 2099), and one microsecond apart within the SAME
    // millisecond (…123001 vs …123002) so the between-window is empty at µs
    // resolution — the boundary lands exactly between the pair.
    await dataSource.query(`UPDATE public.templates SET "createdAt" = '2099-08-20 12:00:00.123001+00'::timestamptz WHERE "templateId" = $1`, [older.templateId]);
    await dataSource.query(`UPDATE public.templates SET "createdAt" = '2099-08-20 12:00:00.123002+00'::timestamptz WHERE "templateId" = $1`, [newer.templateId]);

    const page1 = await service.listCommunity(org.organizationId, caller(org.organizationId), 1);
    expect(page1.items.map((i) => i.templateId)).toEqual([newer.templateId]); // DESC: newer (…002) first
    expect(page1.nextCursor).not.toBeNull();

    const page2 = await service.listCommunity(org.organizationId, caller(org.organizationId), 1, page1.nextCursor!);
    // The older row (…123001) shares the boundary's millisecond; a ms-truncated
    // cursor (…123000) would exclude it (…001 > …000) and SKIP straight to a real
    // (≤ now) row. The µs-precise cursor (…123002) correctly includes it, so the
    // globally-next row after `newer` is `older`.
    expect(page2.items.map((i) => i.templateId)).toEqual([older.templateId]);
  });

  // ─── F4: publishUpdate returns the DB-persisted updatedAt/lockVersion ───────

  it('F4: publishUpdate returns the persisted updatedAt + lockVersion (read-your-writes), not the pre-update snapshot', async () => {
    const org = await seedOrg();
    const flow = await seedFlow(org.organizationId, { nodes: [{ id: 'n1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'echo' } }], edges: [], viewport: { x: 0, y: 0, zoom: 1 } });
    const seeded = await seedCommunityTemplate(org.organizationId, { reviewStatus: TemplateReviewStatusENUM.LIVE, pendingReviewStatus: null, sourceFlowId: flow.flowId });
    // Force a clearly-old updatedAt WITHOUT bumping the version (raw SQL), so the
    // fresh CURRENT_TIMESTAMP the versioned UPDATE writes is unambiguously newer.
    const oldUpdatedAt = new Date('2020-01-01T00:00:00.000Z');
    await dataSource.query('UPDATE public.templates SET "updatedAt" = $1 WHERE "templateId" = $2', [oldUpdatedAt, seeded.templateId]);

    const result = await service.publishUpdate(
      org.organizationId,
      seedUserId,
      seeded.templateId,
      {
        sourceFlowId: flow.flowId,
        name: seeded.name,
        attribution: TemplateAttributionENUM.ANONYMOUS,
      },
      true,
    );

    const dbRow = await templateRepo.findOneByOrFail({ templateId: seeded.templateId });
    // Returned updatedAt is the FRESH persisted value (read-your-writes), not the old snapshot.
    expect(result.updatedAt.getTime()).toBe(dbRow.updatedAt.getTime());
    expect(result.updatedAt.getTime()).toBeGreaterThan(oldUpdatedAt.getTime());
    // lockVersion reflects the DB @VersionColumn bump.
    expect(result.lockVersion).toBe(dbRow.lockVersion);
    expect(result.lockVersion).toBe(seeded.lockVersion + 1);
  });
});
