// svc/src/runs/runStatusEvent.util.spec.ts
import type { EventName } from '../shared/events/eventNames.js';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { mapStatusToEventName } from './runStatusEvent.util.js';

/**
 * Regression guard: ensures mapStatusToEventName emits event names that pass
 * KFEventEmitterV2's name-format validation regex.
 *
 * KFEventEmitterV2 rejects names that don't match /^[a-z]+\.[a-z]+(?:_[a-z]+)*$/
 * (or the permissive 3-segment variant). Previously 'run.timedOut' (camelCase)
 * was rejected silently — TIMED_OUT runs 500d and @OnEvent handlers never fired.
 * After the fix to 'run.timed_out' this test locks the correct form in.
 */
describe('mapStatusToEventName — KFEventEmitterV2 compatibility', () => {
  let emitter: KFEventEmitterV2;

  beforeEach(() => {
    // Use the REAL KFEventEmitterV2 (not a mock) so the name-regex guard fires.
    const ee2 = new EventEmitter2();
    emitter = new KFEventEmitterV2(ee2);
  });

  it.each([
    ['SUCCEEDED', 'run.completed'],
    ['FAILED', 'run.failed'],
    ['TIMED_OUT', 'run.timed_out'],
    ['CANCELLED', 'run.cancelled'],
  ] as const)('mapStatusToEventName(%s) → "%s" is accepted by KFEventEmitterV2', (status, expected) => {
    const name = mapStatusToEventName(status);
    expect(name).toBe(expected);
    // emit() throws synchronously on a bad name — if run.timedOut (camelCase)
    // sneaks back in, this assertion catches it immediately.
    expect(() => emitter.emit(name, {})).not.toThrow();
  });

  it('run.timedOut (camelCase) is REJECTED by KFEventEmitterV2 — ensures we never revert', () => {
    expect(() => emitter.emit('run.timedOut' as EventName, {})).toThrow(/event name must match/);
  });
});
