import { GUARDS_METADATA } from '@nestjs/common/constants.js';
import { FlowPartialRunController } from './flowPartialRun.controller.js';
import { RunsEnqueueService } from '../services/runsEnqueue.service.js';
import { OrgRunRateLimitGuard } from '../guards/org-run-rate-limit.guard.js';

describe('FlowPartialRunController', () => {
  describe('POST /partial', () => {
    let controller: FlowPartialRunController;
    let enqueue: { enqueuePartial: jest.Mock };

    beforeEach(() => {
      enqueue = {
        enqueuePartial: jest.fn().mockResolvedValue({
          flowRunId: 'run-1',
          kind: 'PARTIAL',
        }),
      };
      controller = new FlowPartialRunController(enqueue as unknown as RunsEnqueueService);
    });

    it('returns the created FlowRun with kind=PARTIAL', async () => {
      const result = await controller.createPartialRun('org-1', 'flow-1', { targetVertexId: 'vertex-A' }, { sub: 'user-1' } as unknown as Parameters<FlowPartialRunController['createPartialRun']>[3]);
      expect(enqueue.enqueuePartial).toHaveBeenCalledWith({
        organizationId: 'org-1',
        flowId: 'flow-1',
        targetVertexId: 'vertex-A',
        reuseStrategy: undefined,
        actorUserId: 'user-1',
      });
      expect(result).toEqual({ flowRunId: 'run-1', kind: 'PARTIAL' });
    });

    it('passes undefined actorUserId when user is undefined', async () => {
      await controller.createPartialRun('org-2', 'flow-2', { targetVertexId: 'v-B' }, undefined as unknown as Parameters<FlowPartialRunController['createPartialRun']>[3]);
      expect(enqueue.enqueuePartial).toHaveBeenCalledWith({
        organizationId: 'org-2',
        flowId: 'flow-2',
        targetVertexId: 'v-B',
        reuseStrategy: undefined,
        actorUserId: undefined,
      });
    });

    it('forwards reuseStrategy to enqueuePartial', async () => {
      await controller.createPartialRun('org-3', 'flow-3', { targetVertexId: 'v-C', reuseStrategy: 'REUSE' }, { sub: 'user-3' } as unknown as Parameters<FlowPartialRunController['createPartialRun']>[3]);
      expect(enqueue.enqueuePartial).toHaveBeenCalledWith({
        organizationId: 'org-3',
        flowId: 'flow-3',
        targetVertexId: 'v-C',
        reuseStrategy: 'REUSE',
        actorUserId: 'user-3',
      });
    });

    it('is guarded by OrgRunRateLimitGuard (SVC-SEC-049/208 — partial-run reaches the same enqueue path as runFlow but was previously uncapped)', () => {
      const proto = FlowPartialRunController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      const guards = Reflect.getMetadata(GUARDS_METADATA, proto.createPartialRun) as unknown[] | undefined;
      expect(guards).toContain(OrgRunRateLimitGuard);
    });
  });

  describe('POST /partial/preview', () => {
    it('returns reusable / mustReExecute / lastRunAt from previewReuse', async () => {
      const enqueue = {
        previewReuse: jest.fn().mockResolvedValue({
          reusable: ['A', 'B'],
          mustReExecute: ['C'],
          lastRunAt: new Date('2026-05-04T00:00:00Z'),
        }),
      };
      const controller = new FlowPartialRunController(enqueue as unknown as RunsEnqueueService);
      const result = await controller.previewPartialRun('org-1', 'flow-1', { targetVertexId: 'C' });
      expect(enqueue.previewReuse).toHaveBeenCalledWith({
        organizationId: 'org-1',
        flowId: 'flow-1',
        targetVertexId: 'C',
      });
      expect(result).toEqual({
        reusable: ['A', 'B'],
        mustReExecute: ['C'],
        lastRunAt: '2026-05-04T00:00:00.000Z',
      });
    });

    it('omits lastRunAt when previewReuse returns null', async () => {
      const enqueue = {
        previewReuse: jest.fn().mockResolvedValue({
          reusable: [],
          mustReExecute: ['A'],
          lastRunAt: null,
        }),
      };
      const controller = new FlowPartialRunController(enqueue as unknown as RunsEnqueueService);
      const result = await controller.previewPartialRun('org-1', 'flow-1', { targetVertexId: 'A' });
      expect(result).toEqual({
        reusable: [],
        mustReExecute: ['A'],
        lastRunAt: undefined,
      });
    });
  });
});
