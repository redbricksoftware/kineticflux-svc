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
import type { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';

/**
 * Config round-trip against a real Postgres DB, proving the migration + entity
 * + service line up (default view when no row exists, patch persistence,
 * partial-patch preservation), plus the >=2/no-starve invariant against a
 * stubbed token-svc response (no real token-svc call — that boundary is
 * covered by TokenSvcClientService's own tests). Run via `npm run test:int`.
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
    // SEC-B-03: TierOrgConfigService now owns the >=2/no-starve invariant
    // (moved out of the controller), so it needs a ProviderAllowlistService.
    // Stub token-svc to return zero published tiers — the persistence tests
    // below are not exercising the invariant itself (that has its own
    // dedicated describe block further down), so an empty tier list makes
    // the coverage check a no-op regardless of the allowlist under test.
    const stubTokenSvc = { adminGet: jest.fn().mockResolvedValue({ items: [], nextCursor: null }) };
    service = new TierOrgConfigService(cfgRepo, cfgRepo, orgRepo, new KFEventEmitterV2(new EventEmitter2()), new ProviderAllowlistService(stubTokenSvc as unknown as TokenSvcClientService));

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

describe('ProviderAllowlistService.assertChangeKeepsCoverage — >=2/no-starve invariant (stubbed token-svc)', () => {
  it('rejects a patch that would starve a published tier of failover coverage', async () => {
    const tokenSvc = {
      adminGet: jest.fn().mockResolvedValue({
        items: [
          {
            tierKey: 'SWIFT',
            version: '1.0.0',
            candidates: [
              { provider: 'anthropic', modelSlug: 'x' },
              { provider: 'openai', modelSlug: 'y' },
            ],
          },
        ],
        nextCursor: null,
      }),
    };
    const svc = new ProviderAllowlistService(tokenSvc as unknown as TokenSvcClientService);

    await expect(svc.assertChangeKeepsCoverage(['anthropic'])).rejects.toThrow(/fewer than 2 usable providers/);
    expect(tokenSvc.adminGet).toHaveBeenCalledWith('/v1/admin/tier-routing/published');
  });

  it('allows a patch that keeps every published tier at >=2 serviceable providers', async () => {
    const tokenSvc = {
      adminGet: jest.fn().mockResolvedValue({
        items: [
          {
            tierKey: 'SWIFT',
            version: '1.0.0',
            candidates: [
              { provider: 'anthropic', modelSlug: 'x' },
              { provider: 'openai', modelSlug: 'y' },
              { provider: 'bedrock', modelSlug: 'z' },
            ],
          },
        ],
        nextCursor: null,
      }),
    };
    const svc = new ProviderAllowlistService(tokenSvc as unknown as TokenSvcClientService);

    await expect(svc.assertChangeKeepsCoverage(['anthropic', 'openai'])).resolves.toBeUndefined();
  });

  it('an empty (all-providers) allowlist never starves any published tier', async () => {
    const tokenSvc = {
      adminGet: jest.fn().mockResolvedValue({
        items: [
          {
            tierKey: 'SWIFT',
            version: '1.0.0',
            candidates: [
              { provider: 'anthropic', modelSlug: 'x' },
              { provider: 'openai', modelSlug: 'y' },
            ],
          },
        ],
        nextCursor: null,
      }),
    };
    const svc = new ProviderAllowlistService(tokenSvc as unknown as TokenSvcClientService);

    await expect(svc.assertChangeKeepsCoverage([])).resolves.toBeUndefined();
  });
});
