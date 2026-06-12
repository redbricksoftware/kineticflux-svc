import { NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Reflector } from '@nestjs/core';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { FlowRun } from '@kineticflux/shared-dto';
import { ReconcileArtifactsDTO } from '@kineticflux/shared-dto/run-artifact/dto/reconcile-artifacts.dto';
import { RunArtifactsReconcileInternalController } from './run-artifacts-reconcile-internal.controller.js';
import { RunArtifactService } from '../services/run-artifact.service.js';
import { InternalRunnerGuard } from '../guards/internal-runner.guard.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';

const PLACEHOLDER = '019e4c58-96b3-7104-baf5-ce998faaa507';
const REAL_ID = '6f2c7e1a-7b1d-4e1d-9f2e-2a8b1c4d6e10';

describe('RunArtifactsReconcileInternalController', () => {
  let controller: RunArtifactsReconcileInternalController;
  let service: { reconcileResult: jest.Mock };
  let flowRunGetOne: jest.Mock;

  beforeEach(async () => {
    service = { reconcileResult: jest.fn().mockResolvedValue({ changed: true }) };
    flowRunGetOne = jest.fn().mockResolvedValue({ flowRunId: 'run-001', organizationId: 'org-001' });

    const module = await Test.createTestingModule({
      controllers: [RunArtifactsReconcileInternalController],
      providers: [
        Reflector,
        { provide: RunArtifactService, useValue: service },
        // InternalRunnerGuard requires Redis for nonce replay protection.
        // Unit tests stub it out — replay protection is tested in the guard's own spec.
        { provide: SHARED_REDIS_CLIENT, useValue: { set: jest.fn().mockResolvedValue('OK') } },
        {
          // Read replica injected for server-side org-id resolution (audit svc-H2).
          provide: getRepositoryToken(FlowRun, 'read'),
          useValue: {
            createQueryBuilder: jest.fn().mockReturnValue({
              comment: jest.fn().mockReturnThis(),
              select: jest.fn().mockReturnThis(),
              where: jest.fn().mockReturnThis(),
              getOne: flowRunGetOne,
            }),
          },
        },
      ],
    }).compile();

    controller = module.get(RunArtifactsReconcileInternalController);
  });

  it('controller is defined', () => {
    expect(controller).toBeDefined();
  });

  it('InternalRunnerGuard is applied via @UseGuards', () => {
    const guards: unknown = Reflect.getMetadata('__guards__', RunArtifactsReconcileInternalController);
    expect(guards).toBeDefined();
    expect(guards).toContain(InternalRunnerGuard);
  });

  it('resolves orgId server-side from the FlowRun FK and does NOT trust any body org', async () => {
    const body = { substitutions: [{ placeholderId: PLACEHOLDER, runArtifactId: REAL_ID }] } as ReconcileArtifactsDTO;

    await controller.reconcile('run-001', body);

    // org passed to the service is the one resolved from the FlowRun row,
    // never anything from the body.
    expect(service.reconcileResult).toHaveBeenCalledWith('org-001', 'run-001', body.substitutions);
  });

  it('ignores an attacker-supplied organizationId in the body (svc-H2)', async () => {
    const body = {
      substitutions: [{ placeholderId: PLACEHOLDER, runArtifactId: REAL_ID }],
      // not part of the DTO — if it leaked through, the controller must still
      // resolve org from the FlowRun FK, not from here.
      organizationId: 'org-EVIL',
    } as unknown as ReconcileArtifactsDTO;

    await controller.reconcile('run-001', body);

    expect(service.reconcileResult).toHaveBeenCalledWith('org-001', 'run-001', body.substitutions);
    expect(service.reconcileResult).not.toHaveBeenCalledWith('org-EVIL', expect.anything(), expect.anything());
  });

  it('404s when the FlowRun is not found', async () => {
    flowRunGetOne.mockResolvedValueOnce(null);
    const body = { substitutions: [{ placeholderId: PLACEHOLDER, runArtifactId: REAL_ID }] } as ReconcileArtifactsDTO;

    await expect(controller.reconcile('run-missing', body)).rejects.toBeInstanceOf(NotFoundException);
    expect(service.reconcileResult).not.toHaveBeenCalled();
  });

  it('returns the service result envelope', async () => {
    service.reconcileResult.mockResolvedValueOnce({ changed: false });
    const body = { substitutions: [{ placeholderId: PLACEHOLDER, runArtifactId: REAL_ID }] } as ReconcileArtifactsDTO;

    const result = await controller.reconcile('run-001', body);
    expect(result).toEqual({ changed: false });
  });

  // -------------------------------------------------------------------------
  // Wire body contract — the runner POSTs { substitutions: [...] } and svc
  // validates with the global pipe's { whitelist, forbidNonWhitelisted }.
  // Pin the contract here so a runner/svc drift fails in CI (bug #48 class).
  // -------------------------------------------------------------------------
  describe('ReconcileArtifactsDTO wire contract', () => {
    const VALIDATION_OPTS = { whitelist: true, forbidNonWhitelisted: true };

    const validBody = {
      substitutions: [{ placeholderId: PLACEHOLDER, runArtifactId: REAL_ID }],
    };

    it('accepts a well-formed body', () => {
      const dto = plainToInstance(ReconcileArtifactsDTO, validBody);
      expect(validateSync(dto, VALIDATION_OPTS)).toHaveLength(0);
    });

    it('rejects an unknown top-level property (forbidNonWhitelisted)', () => {
      const dto = plainToInstance(ReconcileArtifactsDTO, { ...validBody, organizationId: 'org-EVIL' });
      const errors = validateSync(dto, VALIDATION_OPTS);
      expect(errors.some((e) => e.property === 'organizationId')).toBe(true);
    });

    it('rejects an empty substitutions array (ArrayMinSize)', () => {
      const dto = plainToInstance(ReconcileArtifactsDTO, { substitutions: [] });
      const errors = validateSync(dto, VALIDATION_OPTS);
      expect(errors.some((e) => e.property === 'substitutions')).toBe(true);
    });

    it('rejects a substitutions array over the @ArrayMaxSize(200) bound (security LOW)', () => {
      // Bound mirrors MAX_LIST_FOR_RUN (the per-run artifact ceiling). A runner
      // can't ship an unbounded substitutions array to the reconcile endpoint.
      const overMax = Array.from({ length: 201 }, () => ({ placeholderId: PLACEHOLDER, runArtifactId: REAL_ID }));
      const errors = validateSync(plainToInstance(ReconcileArtifactsDTO, { substitutions: overMax }), VALIDATION_OPTS);
      const flat = JSON.stringify(errors);
      expect(errors.some((e) => e.property === 'substitutions')).toBe(true);
      expect(flat).toMatch(/arrayMaxSize/i);
    });

    it('accepts a substitutions array exactly at the 200 bound', () => {
      const atMax = Array.from({ length: 200 }, () => ({ placeholderId: PLACEHOLDER, runArtifactId: REAL_ID }));
      const errors = validateSync(plainToInstance(ReconcileArtifactsDTO, { substitutions: atMax }), VALIDATION_OPTS);
      expect(errors).toHaveLength(0);
    });

    it('rejects a non-UUID placeholderId', () => {
      const dto = plainToInstance(ReconcileArtifactsDTO, { substitutions: [{ placeholderId: 'not-a-uuid', runArtifactId: REAL_ID }] });
      const errors = validateSync(dto, VALIDATION_OPTS);
      const flat = JSON.stringify(errors);
      expect(flat).toMatch(/placeholderId/);
    });

    it('rejects an unknown property inside a substitution (nested forbidNonWhitelisted)', () => {
      const dto = plainToInstance(ReconcileArtifactsDTO, { substitutions: [{ placeholderId: PLACEHOLDER, runArtifactId: REAL_ID, sneaky: 'x' }] });
      const errors = validateSync(dto, VALIDATION_OPTS);
      const flat = JSON.stringify(errors);
      expect(flat).toMatch(/sneaky/);
    });
  });
});
