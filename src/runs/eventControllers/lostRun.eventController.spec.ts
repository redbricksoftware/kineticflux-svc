import type { RunsReconcilerService } from '../services/runsReconciler.service.js';
import { LostRunEventController } from './lostRun.eventController.js';

describe('LostRunEventController', () => {
  const setup = (answer: Promise<void> = Promise.resolve()) => {
    const cancelOpenVertexRows = jest.fn().mockReturnValue(answer);
    return { cancelOpenVertexRows, controller: new LostRunEventController({ cancelOpenVertexRows } as unknown as RunsReconcilerService) };
  };
  const failed = { organizationId: 'org-1', flowRunId: 'fr-1', flowId: 'f', flowName: null, errorMessage: null };

  it('closes the open steps of a run that the reaper ended', () => {
    const { controller, cancelOpenVertexRows } = setup();
    controller.onRunFailed({ ...failed, errorType: 'worker_lost' });
    expect(cancelOpenVertexRows).toHaveBeenCalledWith('org-1', 'fr-1');
  });

  it.each(['COMPONENT_ERROR', null, 'enqueue_lost'])('leaves the steps of other failed runs to their events (%s)', (errorType) => {
    const { controller, cancelOpenVertexRows } = setup();
    controller.onRunFailed({ ...failed, errorType });
    expect(cancelOpenVertexRows).not.toHaveBeenCalled();
  });

  it('a failed write disturbs nobody: the sweep at the next boot closes the rows', async () => {
    const { controller } = setup(Promise.reject(new Error('db away')));
    expect(() => controller.onRunFailed({ ...failed, errorType: 'worker_lost' })).not.toThrow();
    await new Promise(setImmediate);
  });
});
