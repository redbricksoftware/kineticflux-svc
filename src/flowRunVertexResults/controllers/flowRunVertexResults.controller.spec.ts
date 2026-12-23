import { BadRequestException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { FlowRunVertexResultDTO, VertexResultStatusENUM } from '@kineticflux/shared-dto';
import type { Response } from 'express';
import { CORS_EXPOSED_HEADERS } from '../../httpHardening.js';
import { FlowRunVertexResultsController } from './flowRunVertexResults.controller.js';
import { FlowRunVertexResultService } from '../services/flowRunVertexResult.service.js';
import { DroppedLlmUsageService } from '../services/droppedLlmUsage.service.js';

describe('FlowRunVertexResultsController', () => {
  let controller: FlowRunVertexResultsController;
  let svc: { listByRunId: jest.Mock; findPayload: jest.Mock };

  beforeEach(async () => {
    svc = { listByRunId: jest.fn(), findPayload: jest.fn() };
    const module: TestingModule = await Test.createTestingModule({
      controllers: [FlowRunVertexResultsController],
      providers: [
        { provide: FlowRunVertexResultService, useValue: svc },
        { provide: DroppedLlmUsageService, useValue: { findByRunId: jest.fn() } },
      ],
    }).compile();
    controller = module.get(FlowRunVertexResultsController);
  });

  it('forwards orgId and flowRunId to the service', async () => {
    const dto: FlowRunVertexResultDTO = {
      flowRunVertexResultId: 'rv-1',
      organizationId: 'org-1',
      flowRunId: 'run-1',
      vertexId: 'v',
      loopVertexId: null,
      iterationIndex: null,
      iterationTotal: null,
      componentId: 'a.b',
      vendor: 'a',
      status: VertexResultStatusENUM.BUILT,
      startedAt: null,
      finishedAt: null,
      durationMs: null,
      inputSummary: null,
      outputSummary: null,
      error: null,
      skipReason: null,
      reusedFromRunId: null,
      eventSeq: '1',
      createdAt: new Date().toISOString(),
      inputTokens: '0',
      outputTokens: '0',
      cacheCreationTokens: '0',
      cacheReadTokens: '0',
      costMicros: '0',
      usageEventId: null,
      modelSlug: null,
      providerSlug: null,
      usageOccurredAt: null,
    };
    svc.listByRunId.mockResolvedValue({ results: [dto], truncated: false });
    const res = { setHeader: jest.fn() };
    const result = await controller.list('org-1', 'run-1', res as unknown as Response);
    expect(svc.listByRunId).toHaveBeenCalledWith('org-1', 'run-1');
    expect(result).toEqual([dto]);
    expect(res.setHeader).not.toHaveBeenCalled();

    // The list alone does not tell that svc sent only the first rows (web-064-04).
    svc.listByRunId.mockResolvedValue({ results: [dto], truncated: true });
    expect(await controller.list('org-1', 'run-1', res as unknown as Response)).toEqual([dto]);
    expect(res.setHeader).toHaveBeenCalledWith('X-Results-Truncated', 'true');
    expect(CORS_EXPOSED_HEADERS).toContain('X-Results-Truncated');
  });

  it('returns the array as-is (no transformation in the controller)', async () => {
    svc.listByRunId.mockResolvedValue({ results: [], truncated: false });
    const result = await controller.list('org-1', 'run-1', { setHeader: jest.fn() } as unknown as Response);
    expect(result).toEqual([]);
  });

  describe('getPayload (VERTEXFIX Task 6 — NULL-safe read path)', () => {
    it('forwards null when iterationIndex is absent from the query string (non-loop vertex)', async () => {
      svc.findPayload.mockResolvedValue({ inputPayload: null, outputPayload: null, payloadPurgedAt: null });
      await controller.getPayload('org-1', 'run-1', 'v1', undefined);
      expect(svc.findPayload).toHaveBeenCalledWith('org-1', 'run-1', 'v1', null, null);
    });

    it('forwards the numeric iterationIndex when present (loop iteration)', async () => {
      svc.findPayload.mockResolvedValue({ inputPayload: null, outputPayload: null, payloadPurgedAt: null });
      await controller.getPayload('org-1', 'run-1', 'v1', 2);
      expect(svc.findPayload).toHaveBeenCalledWith('org-1', 'run-1', 'v1', 2, null);
    });

    it('forwards iterationIndex=0 as the numeric 0, not null (loop iteration 0 is distinct from absent)', async () => {
      svc.findPayload.mockResolvedValue({ inputPayload: null, outputPayload: null, payloadPurgedAt: null });
      await controller.getPayload('org-1', 'run-1', 'v1', 0);
      expect(svc.findPayload).toHaveBeenCalledWith('org-1', 'run-1', 'v1', 0, null);
    });

    it('rejects a negative iterationIndex without calling the service', async () => {
      await expect(controller.getPayload('org-1', 'run-1', 'v1', -1)).rejects.toBeInstanceOf(BadRequestException);
      expect(svc.findPayload).not.toHaveBeenCalled();
    });

    // R2 — addressing one iteration of a NESTED loop needs the path; the index
    // alone is ambiguous there.
    it('forwards a well-formed loopIterationPath alongside the display index', async () => {
      svc.findPayload.mockResolvedValue({ inputPayload: null, outputPayload: null, payloadPurgedAt: null });
      await controller.getPayload('org-1', 'run-1', 'v1', 7, '2.0.7');
      expect(svc.findPayload).toHaveBeenCalledWith('org-1', 'run-1', 'v1', 7, '2.0.7');
    });

    it('accepts a path that names the loop (runner-200-01)', async () => {
      svc.findPayload.mockResolvedValue({ inputPayload: null, outputPayload: null, payloadPurgedAt: null });
      await controller.getPayload('org-1', 'run-1', 'v1', 0, 'L0123456789ab.2.0');
      expect(svc.findPayload).toHaveBeenCalledWith('org-1', 'run-1', 'v1', 0, 'L0123456789ab.2.0');
    });

    it.each(['1.', 'a', '1..2', '-1', 'L0123456789ab', 'Lxyz.0'])('rejects malformed loopIterationPath %p without calling the service', async (path) => {
      await expect(controller.getPayload('org-1', 'run-1', 'v1', 1, path)).rejects.toBeInstanceOf(BadRequestException);
      expect(svc.findPayload).not.toHaveBeenCalled();
    });
  });
});

it.each(['list', 'droppedUsageList'] as const)('%s: a browser keeps no answer, for the page asks again while the run goes on', (method) => {
  expect(Reflect.getMetadata('__headers__', FlowRunVertexResultsController.prototype[method])).toEqual([{ name: 'Cache-Control', value: 'no-store' }]);
});
