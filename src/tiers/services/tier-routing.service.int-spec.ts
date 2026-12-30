import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { type FlowGraph, TierOrgConfig } from '@kineticflux/shared-dto';
import { TierKeyENUM } from '@kineticflux/shared-dto/enums/tierKey.enum';
import type { TierCandidateDTO } from '@kineticflux/shared-dto/tiers/index';
import { DataSource, type Repository } from 'typeorm';
import { migrateDatabase } from '../../../test/helpers/migrateDatabase.js';
import { ENTITIES } from '../../entities.js';
import { CreateTierRoutings1781560000000 } from '../../migrations/1781560000000-CreateTierRoutings.js';
import { runRefusal } from '../../runs/services/runAdmission.js';
import { TierRouting } from '../entities/tier-routing.entity.js';
import { missingKeySettings } from '../platformKeys.js';
import { ServedModelService } from './served-model.service.js';
import { TierRoutingService } from './tier-routing.service.js';

jest.setTimeout(180_000);

const ADMIN = randomUUID();
const FULL = { maxContextTokens: 200_000, supportsToolCalling: true, supportsStructuredOutput: true, supportsStreaming: true, supportsVision: true };
const FLOOR = { minContextTokens: 100_000, requiresToolCalling: true, requiresStructuredOutput: false, requiresStreaming: false, requiresVision: false };
const sla = (targetLatencyP50Ms: number) => ({ slaProfile: { targetLatencyP50Ms, targetLatencyP95Ms: 9000 } });
const model = (slug: string, more: object = {}) => ({ slug, isActive: true, retiredAt: null, ...FULL, ...more });

/** On a database of its own, made by svc's migrations. The catalog of the token service is a stand-in. */
describe('The versions of a capability tier (real Postgres)', () => {
  const database = `kfsvc_tiers_${randomUUID().slice(0, 8)}`;
  const at = { type: 'postgres', host: process.env.DB_HOST, port: Number(process.env.DB_PORT ?? 5432), username: process.env.DB_USER, password: process.env.DB_PASSWORD } as const;
  const catalog: Record<string, object[]> = {
    anthropic: [model('good'), model('no-tools', { supportsToolCalling: false }), model('retired', { retiredAt: '2026-01-01T00:00:00.000Z' }), model('undescribed', { maxContextTokens: 0 })],
    openai: [model('good')],
  };
  const adminGet = jest.fn();
  let settings: Record<string, string> = {};
  let admin: DataSource;
  let ds: DataSource;
  let repo: Repository<TierRouting>;
  let svc: TierRoutingService;
  let n = 0;

  const good: TierCandidateDTO[] = [
    { provider: 'anthropic', modelSlug: 'good' },
    { provider: 'openai', modelSlug: 'good' },
  ];
  const draft = (candidates = good, tierKey = TierKeyENUM.FOCUS) => svc.createDraft({ tierKey, version: `v${++n}`, candidates, capabilityFloor: FLOOR, ...sla(1000) });
  const row = (id: string) => repo.findOneBy({ id });
  const NOT_A_DRAFT = { status: 409, response: { code: 'TIER_NOT_A_DRAFT' } };

  beforeAll(async () => {
    admin = await new DataSource({ ...at, database: 'postgres' }).initialize();
    await admin.query(`CREATE DATABASE "${database}"`);
    await migrateDatabase({ DB_NAME: database, DB_READ_NAME: database });
    ds = await new DataSource({ ...at, database, entities: ENTITIES, synchronize: false }).initialize();
    repo = ds.getRepository(TierRouting);
    svc = new TierRoutingService(repo, repo, { adminGet } as never, { missingFor: (provider: string) => missingKeySettings(provider, (name) => settings[name]) } as never);
  });
  beforeEach(async () => {
    settings = { KF_TIER_ANTHROPIC_KEY: 'a', KF_TIER_OPENAI_KEY: 'o' };
    adminGet.mockReset().mockImplementation((_path: string, { llm }: { llm: string }) => Promise.resolve({ items: catalog[llm] ?? [] }));
    await repo.clear();
  });
  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
    if (!admin?.isInitialized) return;
    await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    await admin.destroy();
  });

  describe('the table', () => {
    it('is what the entity says', async () => {
      await ds.query(`CREATE TABLE "typeorm_metadata" ("type" varchar, "database" varchar, "schema" varchar, "table" varchar, "name" varchar, "value" text)`);
      const { upQueries } = await ds.driver.createSchemaBuilder().log();
      expect(upQueries.map(({ query }) => query).filter((query) => query.includes('tier_routings'))).toEqual([]);
    });

    it('can be taken away and made again, and a second time does no harm', async () => {
      const queryRunner = ds.createQueryRunner();
      const migration = new CreateTierRoutings1781560000000();
      try {
        await migration.down(queryRunner);
        expect(await ds.query(`SELECT to_regclass('tier_routings') AS t, to_regtype('tier_routings_tier_key_enum') AS e`)).toEqual([{ t: null, e: null }]);
        await migration.up(queryRunner);
        await migration.up(queryRunner);
      } finally {
        await queryRunner.release();
      }
      await expect(draft()).resolves.toMatchObject({ status: 'DRAFT', revision: 1 });
    });

    it('takes no published version without its moment, and none without a model', async () => {
      const { id } = await draft();
      await expect(repo.update({ id }, { status: 'PUBLISHED' })).rejects.toThrow('chk_tier_routings_status');
      await expect(repo.update({ id }, { candidates: [] })).rejects.toThrow('chk_tier_routings_candidates');
    });
  });

  describe('publishing', () => {
    it('keeps who, when and the capabilities that were checked, and warns of nothing with two vendors', async () => {
      const { id, version } = await draft();
      const { row: published, warnings } = await svc.publish(id, ADMIN);
      expect(warnings).toEqual([]);
      expect(published).toMatchObject({ status: 'PUBLISHED', publishedByUserId: ADMIN, revision: 2, candidates: good.map((c) => ({ ...c, capabilities: FULL })) });
      expect(await row(id)).toEqual(published);
      expect((await svc.findPublished(TierKeyENUM.FOCUS, version))?.id).toBe(id);
    });

    it('takes one model, and says that nobody takes over', async () => {
      settings = { KF_TIER_ANTHROPIC_KEY: 'a' };
      const { id } = await draft([good[0]]);
      expect(await svc.publish(id, ADMIN)).toMatchObject({ row: { status: 'PUBLISHED' }, warnings: [{ code: 'TIER_NO_FALLBACK' }] });
    });

    it('refuses a vendor without a key and names the setting; the same version goes live once it is set', async () => {
      settings = { KF_TIER_ANTHROPIC_KEY: 'a' };
      const { id } = await draft();
      const problems = [{ code: 'TIER_KEY_MISSING', provider: 'openai', modelSlug: 'good', message: expect.stringContaining('KF_TIER_OPENAI_KEY') as string }];
      await expect(svc.publish(id, ADMIN)).rejects.toMatchObject({ status: 400, response: { code: 'TIER_NOT_PUBLISHABLE', problems } });
      expect(await svc.check(id)).toEqual({ problems, warnings: [] });
      expect((await row(id))?.status).toBe('DRAFT');
      settings.KF_TIER_OPENAI_KEY = 'o';
      await expect(svc.publish(id, ADMIN)).resolves.toMatchObject({ row: { status: 'PUBLISHED' } });
    });

    it.each([
      ['no-tools', 'TIER_MODEL_BELOW_FLOOR'],
      ['undescribed', 'TIER_MODEL_BELOW_FLOOR'],
      ['retired', 'TIER_MODEL_RETIRED'],
      ['nobody-knows-it', 'TIER_MODEL_UNKNOWN'],
    ])('refuses the model %s: %s', async (modelSlug, code) => {
      const { id } = await draft([good[1], { provider: 'anthropic', modelSlug }]);
      await expect(svc.publish(id, ADMIN)).rejects.toMatchObject({ status: 400, response: { problems: [{ code, modelSlug }] } });
    });

    it('refuses a vendor that the runner has no client for, without asking for its models', async () => {
      const { id } = await draft([{ provider: 'deepseek', modelSlug: 'good' }]);
      await expect(svc.publish(id, ADMIN)).rejects.toMatchObject({ response: { problems: [{ code: 'TIER_PROVIDER_NOT_SUPPORTED' }] } });
      expect(adminGet).not.toHaveBeenCalled();
    });

    it('is not done when the token service gives no answer', async () => {
      adminGet.mockRejectedValue(new Error('down'));
      const { id } = await draft();
      await expect(svc.publish(id, ADMIN)).rejects.toThrow('down');
      expect((await row(id))?.status).toBe('DRAFT');
    });

    it('a version can be used once per tier', async () => {
      const first = await draft();
      const again = { tierKey: first.tierKey, version: first.version, candidates: good, capabilityFloor: FLOOR, ...sla(1) };
      await expect(svc.createDraft(again)).rejects.toMatchObject({ status: 409, response: { code: 'TIER_VERSION_EXISTS' } });
      await expect(svc.createDraft({ ...again, tierKey: TierKeyENUM.DEEP })).resolves.toMatchObject({ status: 'DRAFT' });
    });
  });

  it('a run takes the pinned version or the one that was published last, and never a draft', async () => {
    expect(await svc.findPublished(TierKeyENUM.FOCUS)).toBeNull();
    const [a, b, c] = [await draft(), await draft(), await draft()];
    await svc.publish(b.id, ADMIN);
    await svc.publish(a.id, ADMIN);
    expect((await svc.findPublished(TierKeyENUM.FOCUS))?.id).toBe(a.id);
    expect((await svc.findPublished(TierKeyENUM.FOCUS, b.version))?.id).toBe(b.id);
    expect(await svc.findPublished(TierKeyENUM.FOCUS, c.version)).toBeNull();
    expect(await svc.findPublished(TierKeyENUM.DEEP)).toBeNull();
    expect((await svc.listPublished()).map(({ id }) => id)).toEqual([a.id, b.id]);
    expect((await svc.listDrafts()).map(({ id }) => id)).toEqual([c.id]);
  });

  describe('a draft that changes meanwhile', () => {
    it('two people publish it at the same moment: one does, and the other is told', async () => {
      const { id, revision } = await draft();
      // Both have checked it before either of them writes.
      let checking = 0;
      let bothChecked!: () => void;
      const both = new Promise<void>((resolve) => (bothChecked = resolve));
      adminGet.mockImplementation(async (_path: string, { llm }: { llm: string }) => {
        if (++checking === 4) bothChecked();
        await both;
        return { items: catalog[llm] };
      });
      const others = [ADMIN, randomUUID()];
      const results = await Promise.allSettled(others.map((who) => svc.publish(id, who, revision)));
      expect(results.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
      const won = results.findIndex(({ status }) => status === 'fulfilled');
      expect(results[1 - won]).toMatchObject({ reason: { status: 409, response: { code: 'TIER_DRAFT_CHANGED', current: { id, status: 'PUBLISHED' } } } });
      expect(await row(id)).toMatchObject({ status: 'PUBLISHED', revision: 2, publishedByUserId: others[won] });
    });

    it.each(['edited', 'deleted'])('is not published when it is %s while it is checked', async (how) => {
      const { id } = await draft();
      adminGet.mockImplementationOnce(async () => {
        if (how === 'edited') await svc.updateDraft(id, { candidates: [{ provider: 'anthropic', modelSlug: 'nobody-checked-this' }] });
        else await svc.deleteDraft(id);
        return { items: catalog.anthropic };
      });
      await expect(svc.publish(id, ADMIN)).rejects.toMatchObject({ status: 409, response: { code: 'TIER_DRAFT_CHANGED' } });
      expect((await row(id))?.status ?? 'gone').toBe(how === 'edited' ? 'DRAFT' : 'gone');
    });

    it('is not published or saved over a change that was not seen, and says what it is now (web-928-02)', async () => {
      const seen = await draft();
      const other = await svc.updateDraft(seen.id, sla(1));
      expect(other).toMatchObject({ ...sla(1), revision: 2 });
      const refused = { status: 409, response: { code: 'TIER_DRAFT_CHANGED', current: other } };
      await expect(svc.publish(seen.id, ADMIN, seen.revision)).rejects.toMatchObject(refused);
      await expect(svc.updateDraft(seen.id, { ...sla(2), expectedRevision: 1 })).rejects.toMatchObject(refused);
      await expect(svc.updateDraft(seen.id, { expectedRevision: 1 })).rejects.toMatchObject(refused);
      expect(await row(seen.id)).toEqual(other);
      await expect(svc.publish(seen.id, ADMIN, 2)).resolves.toMatchObject({ row: { status: 'PUBLISHED' } });
    });

    it('answers a save with what that save wrote, not with what somebody else saved right after it', async () => {
      const { id } = await draft();
      const values = Array.from({ length: 60 }, (_, i) => i + 100);
      const saved = await Promise.all(values.map((value) => svc.updateDraft(id, sla(value))));
      expect(saved.map((r) => r.slaProfile.targetLatencyP50Ms)).toEqual(values);
      expect(new Set(saved.map((r) => r.revision)).size).toBe(values.length);
    });

    it('waits for an edit that is being written, and then is not published', async () => {
      const { id } = await draft();
      const editor = ds.createQueryRunner();
      await editor.startTransaction();
      try {
        await editor.manager.update(TierRouting, { id }, sla(1));
        const publishing = svc.publish(id, ADMIN).then(
          () => 'published',
          (err: { status?: number }) => err.status,
        );
        const blocked = `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
        while ((await ds.query<unknown[]>(blocked)).length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
        await editor.commitTransaction();
        expect(await publishing).toBe(409);
      } finally {
        if (editor.isTransactionActive) await editor.rollbackTransaction();
        await editor.release();
      }
      expect((await row(id))?.status).toBe('DRAFT');
    });

    it('stays as it is once it is published', async () => {
      const { id } = await draft();
      await svc.publish(id, ADMIN);
      const published = await row(id);
      await expect(svc.publish(id, ADMIN)).rejects.toMatchObject(NOT_A_DRAFT);
      await expect(svc.updateDraft(id, sla(1))).rejects.toMatchObject(NOT_A_DRAFT);
      await expect(svc.updateDraft(id, {})).rejects.toMatchObject(NOT_A_DRAFT);
      await expect(svc.deleteDraft(id)).rejects.toMatchObject(NOT_A_DRAFT);
      expect(await row(id)).toEqual(published);
      await expect(svc.deleteDraft(randomUUID())).rejects.toMatchObject({ status: 404 });
    });
  });

  describe('a run', () => {
    const before = { ...process.env };
    const newOrganization = async () => (await ds.query<Array<{ id: string }>>(`INSERT INTO organizations (name, slug) VALUES ('tiers', $1) RETURNING "organizationId" AS id`, [randomUUID()]))[0].id;
    const step = (data: object): FlowGraph => ({ nodes: [{ id: 'ask', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.llm', ...data } }], edges: [], viewport: { x: 0, y: 0, zoom: 1 } });
    afterEach(() => {
      process.env = { ...before };
    });

    it('does not begin when a step is on a tier that cannot be used; one with a connection of its own does', async () => {
      const organizationId = await newOrganization();
      const refusal = (data: object) => runRefusal(ds.manager, organizationId, step(data), null);
      delete process.env.KF_TIER_ANTHROPIC_KEY;
      const old = { componentVersion: 8 };
      expect(await refusal({ componentVersion: 9 })).toBeNull();
      expect(await refusal(old)).toMatchObject({ code: 'TIER_NOT_AVAILABLE', message: expect.stringContaining('not published') as string });

      settings = { KF_TIER_ANTHROPIC_KEY: 'a' };
      await svc.publish((await draft([good[0]])).id, ADMIN);
      expect(await refusal(old)).toMatchObject({ code: 'TIER_NOT_AVAILABLE', message: expect.stringContaining('no key') as string });
      process.env.KF_TIER_ANTHROPIC_KEY = 'a';
      expect(await refusal(old)).toBeNull();
      expect(await refusal({ componentVersion: 9, modelSource: 'KF_TIER', tier: 'DEEP' })).toMatchObject({ code: 'TIER_NOT_AVAILABLE' });

      await ds.getRepository(TierOrgConfig).insert({ organizationId, providerAllowlist: ['openai'] });
      expect(await refusal(old)).toMatchObject({ code: 'TIER_NOT_AVAILABLE', message: expect.stringContaining('allows') as string });
    });
  });

  it('says which models answered in a run, from the results of its steps', async () => {
    const [organizationId, flowRunId] = [randomUUID(), randomUUID()];
    const results = ds.getRepository('FlowRunVertexResult');
    const served = new ServedModelService({ findOne: () => Promise.resolve({}) } as never, { getForOrg: () => Promise.resolve({ modelDisclosure: true }) } as never, results as never);
    const client = ds.createQueryRunner();
    await client.startTransaction();
    try {
      // Only the reading is looked at: the run and the flow of these rows are not there.
      await client.query(`SET LOCAL session_replication_role = replica`);
      const tier = { providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '1', providerSlug: 'anthropic', modelSlug: 'good' };
      const rows = [
        { ...tier, vertexId: 'b', eventSeq: 5 },
        { ...tier, vertexId: 'b', eventSeq: 7 },
        { ...tier, vertexId: 'b', eventSeq: 6, providerSlug: 'openai' },
        { ...tier, vertexId: 'a', eventSeq: 9 },
        { ...tier, vertexId: 'own', eventSeq: 1, providerSource: 'BYO', tierKey: null, tierVersion: null },
        { vertexId: 'several', eventSeq: 2 },
      ];
      const now = new Date();
      for (const values of rows) await client.manager.getRepository('FlowRunVertexResult').insert({ organizationId, flowRunId, vertexName: 'x', componentId: 'kineticflux.llm', status: 'BUILT', startedAt: now, completedAt: now, ...values });
      await client.commitTransaction();
    } finally {
      if (client.isTransactionActive) await client.rollbackTransaction();
      await client.release();
    }
    const line = (vertexId: string, servedProvider: string) => ({ vertexId, tierKey: 'FOCUS', tierVersion: '1', servedProvider, servedModel: 'good' });
    expect(await served.getForRun(organizationId, flowRunId)).toEqual([line('b', 'anthropic'), line('b', 'openai'), line('a', 'anthropic')]);
    expect(await served.getForRun(randomUUID(), flowRunId)).toEqual([]);
  });
});
