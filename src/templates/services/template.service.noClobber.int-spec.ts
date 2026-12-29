import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { DataSource, Repository } from 'typeorm';
import { Category, Flow, FlowVersion, type FlowNode, PermissionENUM, Template, TemplateScopeENUM, TemplateStatusENUM } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../app.module.js';
import { TemplateService, type TemplateCaller } from './template.service.js';

/**
 * Real-Postgres proof that `patch()`, `archive()` and `unarchive()` do NOT clobber
 * a graph edit committed concurrently (roulette templateserv-1-1).
 *
 * The old code loaded the FULL entity (including the jsonb nodes/edges) and called
 * `templateWrite.save(template)`. TypeORM's `save()` predicates on the PK only and
 * re-writes EVERY column — so an `update()` that committed a new graph between the
 * load and the save was silently reverted (lost update). A mocked-repo unit spec
 * cannot catch this: it never runs the real `UPDATE ... SET nodes = ...`.
 *
 * Each test models the interleave the same way the sibling optimistic-lock spec
 * does: the mutation's initial load returns a STALE snapshot (old graph), while the
 * REAL row is advanced to a new graph underneath (simulating a concurrent
 * `update()` commit). If the write were still a full-entity `save()`, the stale
 * graph would win. The fix issues a column-scoped UPDATE that never touches
 * nodes/edges, so the concurrent graph survives. Run via `npm run test:int`.
 */
describe('TemplateService — patch/archive/unarchive never clobber a concurrent graph edit (real DB)', () => {
  const NAME_PREFIX = 'nctest-';
  const OLD_GRAPH = [{ id: 'n-old' }] as unknown as FlowNode[];
  const NEW_GRAPH = [{ id: 'n-new-committed-by-concurrent-update' }] as unknown as FlowNode[];

  let dataSource: DataSource;
  let templateRepo: Repository<Template>;
  let service: TemplateService;
  let events: { sendMessage: jest.Mock };

  const platformAdmin: TemplateCaller = {
    userId: randomUUID(),
    actingUserId: randomUUID(),
    hasPlatformPermission: (p: PermissionENUM) => p === PermissionENUM.PLATFORM_ADMIN,
    hasOrgRole: () => false,
    mayEditFlowsOf: () => true,
    membershipOrgIds: [],
  };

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
    });
    await dataSource.initialize();
    templateRepo = dataSource.getRepository(Template);
    await cleanup();
    events = { sendMessage: jest.fn().mockResolvedValue(undefined) };
    // read == write == same connection (F3 read-your-writes trivially satisfied);
    // this spec is only about the WRITE path not re-writing the graph.
    service = new TemplateService(templateRepo, templateRepo, dataSource.getRepository(Flow), dataSource.getRepository(FlowVersion), dataSource.getRepository(Category), dataSource, events as never);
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
  }

  async function seed(name: string, status: TemplateStatusENUM = TemplateStatusENUM.ACTIVE): Promise<Template> {
    return templateRepo.save(
      templateRepo.create({
        scope: TemplateScopeENUM.PLATFORM,
        organizationId: null,
        name,
        status,
        nodes: OLD_GRAPH,
        edges: [],
        createdBy: platformAdmin.userId,
        updatedBy: platformAdmin.userId,
      }),
    );
  }

  /**
   * Point the WRITE-repo `findOne` (the mutation's initial load) at a STALE
   * snapshot ONCE, then let every later call (`_reload`, error re-reads) hit the
   * real row. Returns the restore fn.
   */
  function withStaleLoad(stale: Template): jest.SpyInstance {
    const real = templateRepo.findOne.bind(templateRepo);
    return jest
      .spyOn(templateRepo, 'findOne')
      .mockImplementationOnce(() => Promise.resolve(stale))
      .mockImplementation((opts) => real(opts));
  }

  /** Simulate a concurrent `update()` committing a new graph (raw, does not bump version). */
  async function commitConcurrentGraph(templateId: string): Promise<void> {
    await dataSource.query('UPDATE public.templates SET nodes = $1::jsonb WHERE "templateId" = $2', [JSON.stringify(NEW_GRAPH), templateId]);
  }

  it('patch(name) does NOT revert a graph committed after patch loaded the template', async () => {
    const tag = randomUUID();
    const seeded = await seed(`${NAME_PREFIX}${tag}-seed`);
    const stale = { ...seeded, nodes: OLD_GRAPH, categories: [] } as Template;

    const spy = withStaleLoad(stale);
    await commitConcurrentGraph(seeded.templateId);
    try {
      await service.patch(seeded.templateId, { name: `${NAME_PREFIX}${tag}-patched` }, platformAdmin);
    } finally {
      spy.mockRestore();
    }

    const persisted = await templateRepo.findOneByOrFail({ templateId: seeded.templateId });
    expect(persisted.name).toBe(`${NAME_PREFIX}${tag}-patched`); // the patch applied
    expect(persisted.nodes).toEqual(NEW_GRAPH); // the concurrent graph SURVIVED (not clobbered to OLD_GRAPH)
  });

  it('archive() does NOT revert a concurrently-committed graph', async () => {
    const tag = randomUUID();
    const seeded = await seed(`${NAME_PREFIX}${tag}-seed`, TemplateStatusENUM.ACTIVE);
    const stale = { ...seeded, nodes: OLD_GRAPH, categories: [] } as Template;

    const spy = withStaleLoad(stale);
    await commitConcurrentGraph(seeded.templateId);
    try {
      await service.archive(seeded.templateId, platformAdmin);
    } finally {
      spy.mockRestore();
    }

    const persisted = await templateRepo.findOneByOrFail({ templateId: seeded.templateId });
    expect(persisted.status).toBe(TemplateStatusENUM.ARCHIVED); // the archive applied
    expect(persisted.nodes).toEqual(NEW_GRAPH); // graph SURVIVED
  });

  it('unarchive() does NOT revert a concurrently-committed graph', async () => {
    const tag = randomUUID();
    const seeded = await seed(`${NAME_PREFIX}${tag}-seed`, TemplateStatusENUM.ARCHIVED);
    const stale = { ...seeded, nodes: OLD_GRAPH, categories: [] } as Template;

    const spy = withStaleLoad(stale);
    await commitConcurrentGraph(seeded.templateId);
    try {
      await service.unarchive(seeded.templateId, platformAdmin);
    } finally {
      spy.mockRestore();
    }

    const persisted = await templateRepo.findOneByOrFail({ templateId: seeded.templateId });
    expect(persisted.status).toBe(TemplateStatusENUM.ACTIVE); // the unarchive applied
    expect(persisted.nodes).toEqual(NEW_GRAPH); // graph SURVIVED
  });
});
