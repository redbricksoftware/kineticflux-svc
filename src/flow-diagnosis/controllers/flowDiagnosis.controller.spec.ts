import { PATH_METADATA } from '@nestjs/common/constants.js';
import { Reflector } from '@nestjs/core';
import { Test, TestingModule } from '@nestjs/testing';
import { FlowDiagnosis, FlowDiagnosisStatusENUM, PermissionENUM, RunDiagnosisResponseDTO } from '@kineticflux/shared-dto';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { DiagnosisQueryService } from '../services/diagnosisQuery.service.js';
import { FlowDiagnosisController } from './flowDiagnosis.controller.js';

describe('FlowDiagnosisController', () => {
  let controller: FlowDiagnosisController;
  const query = { getForRun: jest.fn(), listForFlow: jest.fn() };

  beforeEach(async () => {
    query.getForRun.mockReset();
    query.listForFlow.mockReset();

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [FlowDiagnosisController],
      providers: [{ provide: DiagnosisQueryService, useValue: query }],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = moduleRef.get(FlowDiagnosisController);
  });

  it('is registered at organizations/:orgId (a DIFFERENT controller from RunsController — see the routing smoke test for the shadowing proof)', () => {
    expect(Reflect.getMetadata(PATH_METADATA, FlowDiagnosisController)).toBe('organizations/:orgId');
  });

  describe('GET runs/:flowRunId/diagnosis', () => {
    it('route path is runs/:flowRunId/diagnosis', () => {
      const proto = FlowDiagnosisController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      expect(Reflect.getMetadata(PATH_METADATA, proto.getForRun)).toBe('runs/:flowRunId/diagnosis');
    });

    it('is guarded by FLOW_READ permission', () => {
      const reflector = new Reflector();
      const proto = FlowDiagnosisController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const permissions = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.getForRun);
      expect(permissions).toContain(PermissionENUM.FLOW_READ);
    });

    it('delegates to DiagnosisQueryService.getForRun with (orgId, flowRunId)', async () => {
      const resp: RunDiagnosisResponseDTO = { relation: 'OWN', diagnosis: { diagnosisId: 'd-1' } as FlowDiagnosis };
      query.getForRun.mockResolvedValueOnce(resp);

      const out = await controller.getForRun('org-1', 'run-1');

      expect(query.getForRun).toHaveBeenCalledWith('org-1', 'run-1');
      expect(out).toBe(resp);
    });
  });

  describe('GET flows/:flowId/diagnoses', () => {
    it('route path is flows/:flowId/diagnoses', () => {
      const proto = FlowDiagnosisController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      expect(Reflect.getMetadata(PATH_METADATA, proto.listForFlow)).toBe('flows/:flowId/diagnoses');
    });

    it('is guarded by FLOW_READ permission', () => {
      const reflector = new Reflector();
      const proto = FlowDiagnosisController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const permissions = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.listForFlow);
      expect(permissions).toContain(PermissionENUM.FLOW_READ);
    });

    it('delegates to DiagnosisQueryService.listForFlow with the parsed limit', async () => {
      const rows = [{ diagnosisId: 'd-1', status: FlowDiagnosisStatusENUM.COMPLETED } as FlowDiagnosis];
      query.listForFlow.mockResolvedValueOnce(rows);

      const out = await controller.listForFlow('org-1', 'flow-1', { limit: 25 });

      expect(query.listForFlow).toHaveBeenCalledWith('org-1', 'flow-1', 25);
      expect(out).toBe(rows);
    });

    it('passes limit through as undefined when the query omits it (service applies the default)', async () => {
      query.listForFlow.mockResolvedValueOnce([]);

      await controller.listForFlow('org-1', 'flow-1', {});

      expect(query.listForFlow).toHaveBeenCalledWith('org-1', 'flow-1', undefined);
    });
  });
});
