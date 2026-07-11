import { Test, TestingModule } from '@nestjs/testing';
import { FlowRunVertexResultDTO, VertexResultStatusENUM } from '@kineticflux/shared-dto';
import { FlowRunVertexResultsController } from './flowRunVertexResults.controller.js';
import { FlowRunVertexResultService } from '../services/flowRunVertexResult.service.js';
import { DroppedLlmUsageService } from '../services/droppedLlmUsage.service.js';

describe('FlowRunVertexResultsController', () => {
  let controller: FlowRunVertexResultsController;
  let svc: { findByRunId: jest.Mock };

  beforeEach(async () => {
    svc = { findByRunId: jest.fn() };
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
    svc.findByRunId.mockResolvedValue([dto]);
    const result = await controller.list('org-1', 'run-1');
    expect(svc.findByRunId).toHaveBeenCalledWith('org-1', 'run-1');
    expect(result).toEqual([dto]);
  });

  it('returns the array as-is (no transformation in the controller)', async () => {
    svc.findByRunId.mockResolvedValue([]);
    const result = await controller.list('org-1', 'run-1');
    expect(result).toEqual([]);
  });
});
