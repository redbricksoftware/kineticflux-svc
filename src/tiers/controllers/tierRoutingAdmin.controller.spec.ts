import { ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { PermissionENUM } from '@kineticflux/shared-dto';
import type { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { httpServer } from '../../../test/helpers/http.js';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { TierRoutingService } from '../services/tier-routing.service.js';
import { TierRoutingAdminController } from './tierRoutingAdmin.controller.js';

const ID = '11111111-1111-4111-8111-111111111111';
const ADMIN = { sub: '22222222-2222-4222-8222-222222222222', userPermissions: [{ organizationId: null, permissions: [PermissionENUM.PLATFORM_ADMIN] }] };
const ACTOR = { actorUserId: ADMIN.sub, actorRole: 'PLATFORM_ADMIN' };
const ROW = { id: ID, tierKey: 'FOCUS', version: '1.0', status: 'DRAFT', revision: 1 };
const NAMED = { id: ID, tierKey: 'FOCUS', version: '1.0' };
const BODY = {
  tierKey: 'FOCUS',
  version: '1.0',
  candidates: [{ provider: 'anthropic', modelSlug: 'sonnet' }],
  capabilityFloor: { minContextTokens: 0, requiresToolCalling: false, requiresStructuredOutput: false, requiresStreaming: false, requiresVision: false },
  slaProfile: { targetLatencyP50Ms: 1, targetLatencyP95Ms: 2 },
};

describe('TierRoutingAdminController', () => {
  let app: NestExpressApplication;
  const tiers = { listPublished: jest.fn(), listDrafts: jest.fn(), check: jest.fn(), createDraft: jest.fn(), updateDraft: jest.fn(), deleteDraft: jest.fn(), publish: jest.fn() };
  const emit = jest.fn();
  const http = () => request(httpServer(app));
  const at = '/admin/tier-routing';

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [TierRoutingAdminController],
      providers: [
        { provide: TierRoutingService, useValue: tiers },
        { provide: KFEventEmitterV2, useValue: { emit } },
      ],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = module.createNestApplication<NestExpressApplication>();
    app.use((req: Request & { user?: unknown }, _res: Response, next: NextFunction) => {
      req.user = ADMIN;
      next();
    });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  });
  beforeEach(() => jest.resetAllMocks());
  afterAll(() => app.close());

  it('reads need TIER_VIEW, changes TIER_CONFIGURE', () => {
    const proto = TierRoutingAdminController.prototype as unknown as Record<string, () => unknown>;
    const needs = (name: string) => new Reflector().get<PermissionENUM[]>(PERMISSIONS_KEY, proto[name]);
    for (const name of ['listPublished', 'listDrafts', 'check']) expect(needs(name)).toEqual([PermissionENUM.TIER_VIEW]);
    for (const name of ['createDraft', 'updateDraft', 'deleteDraft', 'publish']) expect(needs(name)).toEqual([PermissionENUM.TIER_CONFIGURE]);
  });

  it('creates, edits, publishes and deletes, and each is audited with who did it', async () => {
    tiers.createDraft.mockResolvedValue(ROW);
    await http().post(at).send(BODY).expect(201, ROW);
    expect(tiers.createDraft).toHaveBeenCalledWith(expect.objectContaining(BODY));
    expect(emit).toHaveBeenLastCalledWith('tier_registry.draft_created', { ...NAMED, ...ACTOR });

    tiers.updateDraft.mockResolvedValue(ROW);
    await http().patch(`${at}/${ID}`).send({ slaProfile: BODY.slaProfile, expectedRevision: 1 }).expect(200, ROW);
    expect(emit).toHaveBeenLastCalledWith('tier_registry.draft_updated', { ...NAMED, fields: ['slaProfile'], ...ACTOR });

    const warnings = [{ code: 'TIER_NO_FALLBACK', message: 'one vendor' }];
    tiers.publish.mockResolvedValue({ row: ROW, warnings });
    await http()
      .post(`${at}/${ID}/publish`)
      .send({ expectedRevision: 2 })
      .expect(201, { ...ROW, warnings });
    expect(tiers.publish).toHaveBeenCalledWith(ID, ADMIN.sub, 2);
    expect(emit).toHaveBeenLastCalledWith('tier_registry.published', { ...NAMED, ...ACTOR });

    tiers.deleteDraft.mockResolvedValue(NAMED);
    await http().delete(`${at}/${ID}`).expect(204);
    expect(emit).toHaveBeenLastCalledWith('tier_registry.draft_deleted', { ...NAMED, ...ACTOR });
  });

  it('audits nothing that was refused', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    tiers.deleteDraft.mockRejectedValue(new Error('no'));
    await http().delete(`${at}/${ID}`).expect(500);
    expect(emit).not.toHaveBeenCalled();
  });

  it.each([
    ['a version named latest', { ...BODY, version: 'latest' }],
    ['no candidates', { ...BODY, candidates: [] }],
    ['a tier that there is not', { ...BODY, tierKey: 'HUGE' }],
    ['no floor', { ...BODY, capabilityFloor: undefined }],
    ['a state of its own', { ...BODY, status: 'PUBLISHED' }],
    ['a list', []],
  ])('refuses a draft with %s', async (_what, body) => {
    await http().post(at).send(body).expect(400);
    expect(tiers.createDraft).not.toHaveBeenCalled();
  });

  it.each([{ candidates: null }, { slaProfile: null }, { expectedRevision: null }, { expectedRevision: 0 }, { version: '2.0' }])('refuses the edit %j', async (body) => {
    await http().patch(`${at}/${ID}`).send(body).expect(400);
    expect(tiers.updateDraft).not.toHaveBeenCalled();
  });

  it('refuses to publish with a revision of null, which is not "none"', async () => {
    await http().post(`${at}/${ID}/publish`).send({ expectedRevision: null }).expect(400);
    expect(tiers.publish).not.toHaveBeenCalled();
  });
});
