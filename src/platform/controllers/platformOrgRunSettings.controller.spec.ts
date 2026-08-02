import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { Organization } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { PlatformRequest } from '../helpers/platformRequest.js';
import { UpdateOrgRunSettingsDTO } from '../dto/platformOrgRunSettings.dto.js';
import { PlatformOrgRunSettingsController } from './platformOrgRunSettings.controller.js';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { assertControllerGuardMetadata } from '../../../test-support/assertControllerGuardMetadata.js';

describe('PlatformOrgRunSettingsController — authz wiring (SVC-TEST-117)', () => {
  it('carries the platform guard trio and requires PLATFORM_ADMIN (class-level)', () => {
    assertControllerGuardMetadata({
      controllerClass: PlatformOrgRunSettingsController,
      expectedGuards: [AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard],
      classPermissions: [PermissionENUM.PLATFORM_ADMIN],
    });
  });
});

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ACTOR = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

const fakeReq = { user: { sub: ACTOR }, platformRole: 'PLATFORM_ADMIN' } as unknown as PlatformRequest;

function buildOrg(overrides: Partial<Organization> = {}): Organization {
  return {
    organizationId: ORG,
    name: 'Test Org',
    slug: 'test-org',
    isActive: true,
    externalOrgId: null,
    runsMaxConcurrent: 5,
    runsMinScheduleIntervalSeconds: 900,
    ...overrides,
  } as unknown as Organization;
}

describe('PlatformOrgRunSettingsController', () => {
  let ctrl: PlatformOrgRunSettingsController;
  const orgReadRepo = { findOne: jest.fn() };
  const orgWriteRepo = { update: jest.fn() };
  const events = { emit: jest.fn() };

  beforeEach(async () => {
    jest.clearAllMocks();

    const mod = await Test.createTestingModule({
      controllers: [PlatformOrgRunSettingsController],
      providers: [
        { provide: getRepositoryToken(Organization, 'read'), useValue: orgReadRepo },
        { provide: getRepositoryToken(Organization), useValue: orgWriteRepo },
        { provide: KFEventEmitterV2, useValue: events },
      ],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PlatformAdminGuard)
      .useValue({ canActivate: () => true })
      .compile();

    ctrl = mod.get(PlatformOrgRunSettingsController);
  });

  it('persists runsMinScheduleIntervalSeconds and emits an event', async () => {
    const originalOrg = buildOrg({ runsMinScheduleIntervalSeconds: 900 });
    const updatedOrg = buildOrg({ runsMinScheduleIntervalSeconds: 300 });

    orgReadRepo.findOne.mockResolvedValueOnce(originalOrg).mockResolvedValueOnce(updatedOrg);
    orgWriteRepo.update.mockResolvedValue({ affected: 1 });

    const dto: UpdateOrgRunSettingsDTO = { runsMinScheduleIntervalSeconds: 300 };
    const result = await ctrl.updateRunSettings(ORG, dto, fakeReq);

    expect(orgWriteRepo.update).toHaveBeenCalledWith({ organizationId: ORG }, expect.objectContaining({ runsMinScheduleIntervalSeconds: 300 }));
    expect(events.emit).toHaveBeenCalledWith('organization.run_settings_updated', expect.objectContaining({ organizationId: ORG, runsMinScheduleIntervalSeconds: 300, updatedByUserId: ACTOR }));
    expect(result.runsMinScheduleIntervalSeconds).toBe(300);
  });

  it('throws 404 when the organization does not exist', async () => {
    orgReadRepo.findOne.mockResolvedValue(null);

    const dto: UpdateOrgRunSettingsDTO = { runsMinScheduleIntervalSeconds: 300 };
    await expect(ctrl.updateRunSettings(ORG, dto, fakeReq)).rejects.toThrow(NotFoundException);

    expect(orgWriteRepo.update).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('is a no-op when the DTO has no fields', async () => {
    const org = buildOrg({ runsMinScheduleIntervalSeconds: 900 });
    orgReadRepo.findOne.mockResolvedValue(org);

    const dto: UpdateOrgRunSettingsDTO = {};
    const result = await ctrl.updateRunSettings(ORG, dto, fakeReq);

    expect(orgWriteRepo.update).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
    expect(result).toBe(org);
  });

  it('rejects a floor below the system hard minimum (default 30s) with SCHEDULE_FLOOR_BELOW_SYSTEM_MIN', async () => {
    const dto: UpdateOrgRunSettingsDTO = { runsMinScheduleIntervalSeconds: 10 };
    await expect(ctrl.updateRunSettings(ORG, dto, fakeReq)).rejects.toBeInstanceOf(BadRequestException);
    await expect(ctrl.updateRunSettings(ORG, dto, fakeReq)).rejects.toMatchObject({ response: { code: 'SCHEDULE_FLOOR_BELOW_SYSTEM_MIN' } });
    expect(orgWriteRepo.update).not.toHaveBeenCalled();
  });

  it('accepts a floor at the system hard minimum (30s)', async () => {
    const originalOrg = buildOrg({ runsMinScheduleIntervalSeconds: 900 });
    const updatedOrg = buildOrg({ runsMinScheduleIntervalSeconds: 30 });
    orgReadRepo.findOne.mockResolvedValueOnce(originalOrg).mockResolvedValueOnce(updatedOrg);
    orgWriteRepo.update.mockResolvedValue({ affected: 1 });

    const result = await ctrl.updateRunSettings(ORG, { runsMinScheduleIntervalSeconds: 30 }, fakeReq);
    expect(result.runsMinScheduleIntervalSeconds).toBe(30);
  });
});

describe('UpdateOrgRunSettingsDTO validation', () => {
  it('rejects runsMinScheduleIntervalSeconds below Min(1)', async () => {
    const errors = await validate(plainToInstance(UpdateOrgRunSettingsDTO, { runsMinScheduleIntervalSeconds: 0 }));
    expect(errors.length).toBeGreaterThan(0);
  });

  it('rejects runsMinScheduleIntervalSeconds above Max(86400)', async () => {
    const errors = await validate(plainToInstance(UpdateOrgRunSettingsDTO, { runsMinScheduleIntervalSeconds: 86401 }));
    expect(errors.length).toBeGreaterThan(0);
  });

  it('accepts a valid runsMinScheduleIntervalSeconds', async () => {
    const errors = await validate(plainToInstance(UpdateOrgRunSettingsDTO, { runsMinScheduleIntervalSeconds: 300 }));
    expect(errors).toHaveLength(0);
  });

  it('accepts an empty object (all fields optional)', async () => {
    const errors = await validate(plainToInstance(UpdateOrgRunSettingsDTO, {}));
    expect(errors).toHaveLength(0);
  });
});
