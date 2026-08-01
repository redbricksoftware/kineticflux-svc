import { Logger } from '@nestjs/common';
import type { FlowComputeChargeService } from '../services/flowComputeCharge.service.js';
import { FlowComputeChargeEventController } from './flowComputeCharge.eventController.js';

const ORG_ID = '00000000-0000-4000-8000-000000000000';
const RUN_ID = '11111111-1111-4111-8111-111111111111';

function harness() {
  const chargeForRun = jest.fn().mockResolvedValue('charged');
  const controller = new FlowComputeChargeEventController({ chargeForRun } as unknown as FlowComputeChargeService);
  return { controller, chargeForRun };
}

/** Lets a `void`-ed promise settle so the assertion sees the call's outcome. */
const flush = () => new Promise((r) => setImmediate(r));

describe('FlowComputeChargeEventController', () => {
  it.each([
    ['run.completed', 'onRunCompleted'],
    ['run.failed', 'onRunFailed'],
    ['run.timed_out', 'onRunTimedOut'],
    ['run.cancelled', 'onRunCancelled'],
  ] as const)('charges on %s', async (_eventName, method) => {
    const { controller, chargeForRun } = harness();
    controller[method]({ organizationId: ORG_ID, flowRunId: RUN_ID });
    await flush();
    expect(chargeForRun).toHaveBeenCalledWith(RUN_ID, ORG_ID);
  });

  /**
   * The bus is a synchronous EventEmitter2: whatever a listener returns is
   * awaited by `emitAsync` callers and, worse, blocks the emitting request path
   * for `emit`. A token-svc round-trip must never sit on it — so the handlers
   * return void, not a promise, and the charge is fired off to the side.
   */
  it('returns synchronously without awaiting the token-svc round-trip', () => {
    const { controller, chargeForRun } = harness();
    let settled = false;
    chargeForRun.mockImplementation(() => new Promise((resolve) => setTimeout(() => ((settled = true), resolve('charged')), 20)));

    expect(controller.onRunCompleted({ organizationId: ORG_ID, flowRunId: RUN_ID })).toBeUndefined();
    expect(settled).toBe(false);
  });

  /**
   * Two payload shapes reach these events from seven different writers, so the
   * listener reads only the two fields both shapes carry and re-queries the rest.
   */
  it('ignores every field except organizationId and flowRunId', async () => {
    const { controller, chargeForRun } = harness();
    controller.onRunCompleted({ organizationId: ORG_ID, flowRunId: RUN_ID, flowId: 'flow-1', status: 'SUCCEEDED', extra: { nested: true } } as never);
    await flush();
    expect(chargeForRun).toHaveBeenCalledWith(RUN_ID, ORG_ID);
  });

  it.each([
    ['a missing organizationId', { flowRunId: RUN_ID }],
    ['a missing flowRunId', { organizationId: ORG_ID }],
    ['an empty payload', {}],
  ])('skips %s instead of calling with undefined', async (_label, payload) => {
    const { controller, chargeForRun } = harness();
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      controller.onRunCompleted(payload as never);
      await flush();
      expect(chargeForRun).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('swallows a rejection from the charge service so the emitter never sees an unhandled rejection', async () => {
    const { controller, chargeForRun } = harness();
    chargeForRun.mockRejectedValue(new Error('boom'));
    const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      expect(() => controller.onRunCompleted({ organizationId: ORG_ID, flowRunId: RUN_ID })).not.toThrow();
      await flush();
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});
