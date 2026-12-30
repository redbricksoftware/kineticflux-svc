import { config as loadEnv } from 'dotenv';
loadEnv();

import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Repository } from 'typeorm';
import { Organization, TierOrgConfig, User } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../app.module.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { TierOrgConfigService } from './tier-org-config.service.js';
import { ProviderAllowlistService } from './provider-allowlist.service.js';
import type { TierRoutingService } from './tier-routing.service.js';

/**
 * Config round-trip against a real Postgres DB, proving the migration + entity
 * + service line up (default view when no row exists, patch persistence,
 * partial-patch preservation). Run via `npm run test:int`.
 */
describe('TierOrgConfigService — config round-trip (real DB)', () => {
  let moduleRef: TestingModule;
  let orgRepo: Repository<Organization>;
  let cfgRepo: Repository<TierOrgConfig>;
  let userRepo: Repository<User>;
  let service: TierOrgConfigService;
  let actorUserId: string;
  const createdOrgIds: string[] = [];

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          type: 'postgres',
          host: process.env.DB_HOST ?? 'localhost',
          port: Number(process.env.DB_PORT ?? 5432),
          username: process.env.DB_USER ?? 'postgres',
          password: process.env.DB_PASSWORD ?? 'postgres',
          database: process.env.DB_NAME ?? 'kineticflux',
          entities: ENTITIES,
          synchronize: false,
          logging: false,
        }),
        TypeOrmModule.forFeature([TierOrgConfig, Organization, User]),
      ],
    }).compile();

    orgRepo = moduleRef.get(getRepositoryToken(Organization));
    cfgRepo = moduleRef.get(getRepositoryToken(TierOrgConfig));
    userRepo = moduleRef.get(getRepositoryToken(User));
    // Single test DB, no separate read replica here — the same repo instance
    // stands in for both the write and 'read' injection points.
    // No tier is published, so every list keeps its coverage: provider-allowlist.service.spec.ts has the rule itself.
    const noTiers = { listPublished: () => Promise.resolve([]) } as unknown as TierRoutingService;
    service = new TierOrgConfigService(cfgRepo, cfgRepo, orgRepo, new KFEventEmitterV2(new EventEmitter2()), new ProviderAllowlistService(noTiers));

    // updatedByUserId is a uuid column — a real User row (not a bare literal
    // like 'user-1') is required for the value to pass Postgres's uuid syntax
    // check, mirroring schedulePoller.int-spec.ts's fixture-user convention.
    const actor = await userRepo.save(
      userRepo.create({
        emailOrUserName: `tier-org-config-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.test`,
        name: 'Tier Config Tester',
      }),
    );
    actorUserId = actor.userId;
  });

  afterAll(async () => {
    if (createdOrgIds.length) {
      await cfgRepo.delete(createdOrgIds);
      await orgRepo.delete(createdOrgIds);
    }
    if (actorUserId) await userRepo.delete(actorUserId);
    await moduleRef?.close();
  });

  async function makeOrg(): Promise<string> {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const org = await orgRepo.save(orgRepo.create({ name: `Tier Test ${suffix}`, slug: `tier-test-${suffix}` }));
    createdOrgIds.push(org.organizationId);
    return org.organizationId;
  }

  it('getForOrg returns platform defaults when no row exists', async () => {
    const orgId = await makeOrg();
    const view = await service.getForOrg(orgId);
    expect(view).toEqual({ providerAllowlist: [], modelDisclosure: false, updatedAt: null });
  });

  it('update persists a patch and getForOrg reflects it', async () => {
    const orgId = await makeOrg();
    const updated = await service.update(orgId, { providerAllowlist: ['anthropic', 'openai'], modelDisclosure: true }, actorUserId);
    expect(updated.providerAllowlist).toEqual(['anthropic', 'openai']);
    expect(updated.modelDisclosure).toBe(true);
    expect(updated.updatedAt).not.toBeNull();

    const reread = await service.getForOrg(orgId);
    expect(reread).toEqual(updated);
  });

  it('update is a partial patch — an omitted field keeps its previously persisted value', async () => {
    const orgId = await makeOrg();
    await service.update(orgId, { providerAllowlist: ['anthropic'] }, actorUserId);
    const after = await service.update(orgId, { modelDisclosure: true }, actorUserId);
    expect(after.providerAllowlist).toEqual(['anthropic']);
    expect(after.modelDisclosure).toBe(true);
  });

  it('getForOrg throws NotFoundException for a nonexistent org', async () => {
    await expect(service.getForOrg('00000000-0000-0000-0000-000000000000')).rejects.toThrow('not found');
  });
});
