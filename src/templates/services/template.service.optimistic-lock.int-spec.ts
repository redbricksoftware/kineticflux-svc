import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { DataSource, Repository } from 'typeorm';
import { Category, Flow, FlowVersion, PermissionENUM, Template, TemplateScopeENUM, TemplateStatusENUM } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../app.module.js';
import { TemplateService, type TemplateCaller } from './template.service.js';

/**
 * Real-Postgres proof that TemplateService's optimistic lock is enforced by the
 * DB WRITE, not just the advisory `_assertLockVersion` pre-check (F2, roulette).
 *
 * `em.save()` predicates its UPDATE on the primary key only (TypeORM 1.1.0 bumps
 * the @VersionColumn in SET but never in WHERE), so two authorized editors that
 * each pass the pre-check at version N — the genuine interleave — would silently
 * last-write-win. A fully-mocked unit spec cannot see this: it never runs the
 * real `UPDATE ... WHERE "lockVersion" = :claimed`. This spec drives two writes
 * that both target version N against a real row and proves the second is rejected
 * (TEMPLATE_STALE 409) with the first editor's data intact. Run via
 * `npm run test:int`.
 */
describe('TemplateService — DB-enforced optimistic lock (real DB)', () => {
  // Every template this spec touches is named `NAME_PREFIX*` so cleanup is a
  // single prefixed DELETE and no fixed name can collide across runs on
  // uq_template_name_per_scope.
  const NAME_PREFIX = 'oltest-';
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
      // svc-31-F5-style default to the test DB so a hand-run `jest <file>` does
      // not round-trip rows through a developer's live `kineticflux` DB.
      database: process.env.DB_NAME ?? 'kineticflux_svc_test',
      entities: ENTITIES,
      synchronize: false,
      logging: false,
    });
    await dataSource.initialize();
    templateRepo = dataSource.getRepository(Template);
    await cleanup();
    events = { sendMessage: jest.fn().mockResolvedValue(undefined) };
    // Reads and writes both point at the same real connection for this spec — the
    // read-your-writes reload (F3) is trivially satisfied, which keeps the focus
    // on the WRITE-side version enforcement.
    service = new TemplateService(templateRepo, templateRepo, dataSource.getRepository(Flow), dataSource.getRepository(FlowVersion), dataSource.getRepository(Category), dataSource, events as never);
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await cleanup();
      await dataSource.destroy();
    }
  });

  async function cleanup(): Promise<void> {
    // deletedDate is a @DeleteDateColumn — use a hard delete via query builder so
    // leftover rows never accumulate across runs.
    await templateRepo
      .createQueryBuilder()
      .delete()
      .from(Template)
      .where('name LIKE :p', { p: `${NAME_PREFIX}%` })
      .execute();
  }

  async function seedPlatformTemplate(name: string): Promise<Template> {
    return templateRepo.save(
      templateRepo.create({
        scope: TemplateScopeENUM.PLATFORM,
        organizationId: null,
        name,
        status: TemplateStatusENUM.ACTIVE,
        nodes: [],
        edges: [],
        createdBy: platformAdmin.userId,
        updatedBy: platformAdmin.userId,
      }),
    );
  }

  function inlineDto(name: string, lockVersion: number) {
    return { name, graph: { nodes: [], edges: [] }, blankedFields: [], lockVersion };
  }

  it('a version-matched update commits and increments lockVersion (real UPDATE)', async () => {
    const tag = randomUUID();
    const seeded = await seedPlatformTemplate(`${NAME_PREFIX}${tag}-seed`);
    expect(seeded.lockVersion).toBe(1); // @VersionColumn starts at 1 on insert

    const committedName = `${NAME_PREFIX}${tag}-committed`;
    const result = await service.update(seeded.templateId, inlineDto(committedName, 1), platformAdmin);

    expect(result.name).toBe(committedName);
    expect(result.lockVersion).toBe(2);
    const persisted = await templateRepo.findOneByOrFail({ templateId: seeded.templateId });
    expect(persisted.name).toBe(committedName);
    expect(persisted.lockVersion).toBe(2);
  });

  it('genuine interleave: two writes at version N — the second gets TEMPLATE_STALE 409, NOT last-write-win', async () => {
    const tag = randomUUID();
    const seeded = await seedPlatformTemplate(`${NAME_PREFIX}${tag}-seed`);
    expect(seeded.lockVersion).toBe(1);

    // Editor A commits first (v1 → v2).
    const nameA = `${NAME_PREFIX}${tag}-editorA`;
    await service.update(seeded.templateId, inlineDto(nameA, 1), platformAdmin);

    // Editor B loaded at v1 too and passed its pre-check BEFORE A committed. Model
    // that by fooling the pre-check's writer read into returning the stale v1
    // snapshot for B's load ONLY; the _handleSaveError fresh read (2nd call) falls
    // through to the REAL row (v2). This isolates the DB-level guard: if the write
    // were still PK-only (em.save), B would last-write-win here.
    const staleSnapshot = { ...seeded, lockVersion: 1, categories: [] } as Template;
    const realFindOne = templateRepo.findOne.bind(templateRepo);
    const spy = jest
      .spyOn(templateRepo, 'findOne')
      .mockImplementationOnce(() => Promise.resolve(staleSnapshot))
      .mockImplementation((opts) => realFindOne(opts));

    try {
      await expect(service.update(seeded.templateId, inlineDto(`${NAME_PREFIX}${tag}-editorB`, 1), platformAdmin)).rejects.toMatchObject({
        response: { code: 'TEMPLATE_STALE', currentLockVersion: 2, yourLockVersion: 1 },
      });
    } finally {
      spy.mockRestore();
    }

    // No last-write-win: A's data survived; B never persisted.
    const persisted = await templateRepo.findOneByOrFail({ templateId: seeded.templateId });
    expect(persisted.name).toBe(nameA);
    expect(persisted.lockVersion).toBe(2);
  });

  it('affected === 0 with the row hard-deleted → 404, not a 500 (F4 null-guard, real DB)', async () => {
    const tag = randomUUID();
    const seeded = await seedPlatformTemplate(`${NAME_PREFIX}${tag}-seed`);

    // Fool the pre-check into passing with a stale in-memory snapshot, then delete
    // the real row so the version-predicated UPDATE affects 0 rows AND the
    // _handleSaveError fresh read finds nothing.
    const staleSnapshot = { ...seeded, categories: [] } as Template;
    const realFindOne = templateRepo.findOne.bind(templateRepo);
    const spy = jest
      .spyOn(templateRepo, 'findOne')
      .mockImplementationOnce(() => Promise.resolve(staleSnapshot))
      .mockImplementation((opts) => realFindOne(opts));
    await templateRepo.delete({ templateId: seeded.templateId });

    try {
      // NotFoundException → 404; the guard must not deref a null fresh row into a 500.
      await expect(service.update(seeded.templateId, inlineDto(`${NAME_PREFIX}${tag}-gone`, seeded.lockVersion), platformAdmin)).rejects.toMatchObject({ status: 404 });
    } finally {
      spy.mockRestore();
    }
  });

  it('ConflictException is the shape controllers map to 409', async () => {
    // Sanity: an already-stale submit (caught by the pre-check) throws a Nest
    // ConflictException (409), not a raw error.
    const tag = randomUUID();
    const seeded = await seedPlatformTemplate(`${NAME_PREFIX}${tag}-seed`);
    await service.update(seeded.templateId, inlineDto(`${NAME_PREFIX}${tag}-first`, 1), platformAdmin);
    await expect(service.update(seeded.templateId, inlineDto(`${NAME_PREFIX}${tag}-stale`, 1), platformAdmin)).rejects.toBeInstanceOf(ConflictException);
  });
});
