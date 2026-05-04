import { FlowPartialRunController } from './flowPartialRun.controller';
import { RunsEnqueueService } from '../services/runsEnqueue.service';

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
      const result = await controller.createPartialRun(
        'org-1',
        'flow-1',
        { targetVertexId: 'vertex-A' },
        { sub: 'user-1' } as any,
      );
      expect(enqueue.enqueuePartial).toHaveBeenCalledWith({
        organizationId: 'org-1',
        flowId: 'flow-1',
        targetVertexId: 'vertex-A',
        actorUserId: 'user-1',
      });
      expect(result).toEqual({ flowRunId: 'run-1', kind: 'PARTIAL' });
    });

    it('passes undefined actorUserId when user is undefined', async () => {
      await controller.createPartialRun('org-2', 'flow-2', { targetVertexId: 'v-B' }, undefined as any);
      expect(enqueue.enqueuePartial).toHaveBeenCalledWith({
        organizationId: 'org-2',
        flowId: 'flow-2',
        targetVertexId: 'v-B',
        actorUserId: undefined,
      });
    });
  });
});
