import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import type { DroppedLlmUsageRecordDTO } from '@kineticflux/shared-dto/runs/droppedLlmUsage.dto';
import { FlowRunVertexResultsController } from './flowRunVertexResults.controller.js';
import { DroppedLlmUsageService } from '../services/droppedLlmUsage.service.js';
import { FlowRunVertexResultService } from '../services/flowRunVertexResult.service.js';

describe('FlowRunVertexResultsController — dropped-usage', () => {
  let controller: FlowRunVertexResultsController;
  let droppedUsage: { findByRunId: jest.Mock };

  beforeEach(async () => {
    droppedUsage = { findByRunId: jest.fn() };
    const module: TestingModule = await Test.createTestingModule({
      controllers: [FlowRunVertexResultsController],
      providers: [
        { provide: FlowRunVertexResultService, useValue: { findByRunId: jest.fn(), findPayload: jest.fn() } },
        { provide: DroppedLlmUsageService, useValue: droppedUsage },
      ],
    }).compile();
    controller = module.get(FlowRunVertexResultsController);
  });

  it('forwards orgId and flowRunId to DroppedLlmUsageService.findByRunId and returns its result', async () => {
    const record: DroppedLlmUsageRecordDTO = {
      id: 'dlu-1',
      organizationId: 'org-1',
      flowRunId: 'run-1',
      vertexId: 'v1',
      componentType: 'anthropic.chat',
      dropSeq: 0,
      reason: 'missing-provider-or-model',
      inputTokens: 100,
      outputTokens: 50,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      durationSec: 1.2,
      characterCount: null,
      occurredAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    };
    droppedUsage.findByRunId.mockResolvedValue([record]);

    const result = await controller.droppedUsageList('org-1', 'run-1');

    expect(droppedUsage.findByRunId).toHaveBeenCalledWith('org-1', 'run-1');
    expect(result).toEqual([record]);
  });

  it('propagates NotFoundException when org B reads org A\'s run (404)', async () => {
    droppedUsage.findByRunId.mockRejectedValue(new NotFoundException('flow run not found'));

    await expect(controller.droppedUsageList('org-b', 'run-owned-by-org-a')).rejects.toBeInstanceOf(NotFoundException);
    expect(droppedUsage.findByRunId).toHaveBeenCalledWith('org-b', 'run-owned-by-org-a');
  });
});
