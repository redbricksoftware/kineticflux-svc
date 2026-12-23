import type { EventName, TwoPartEventName } from './eventNames.js';
import type { KFEventEmitterV2 } from './kfEventEmitterV2.service.js';

/**
 * An event to emit AFTER the surrounding `dataSource.transaction` commits.
 *
 * `via` preserves the original dispatch: `send` = strict two-segment
 * `KFEventEmitterV2.sendMessage`; `emit` = the permissive 2-or-3-segment form.
 *
 * WHY a value instead of an inline `await events.sendMessage(...)`:
 * KFEventEmitterV2 dispatches EventEmitter2 listeners SYNCHRONOUSLY, and real
 * subscribers write to their own connections (mutation-audit.consumer,
 * triggerStreamRuntime). Emitting from inside a transaction therefore lets a
 * consumer observe — and durably record — a mutation that a later step rolls
 * back, and an emitter/listener throw aborts the enclosing save. Collecting
 * here and flushing after commit closes both directions at once.
 *
 * Introduced by FlowService's F2 roulette fix; hoisted out of flow.service.ts
 * when TriggerCrudService/TriggerSyncService adopted the same pipeline, so the
 * two feature areas cannot drift into incompatible shapes.
 */
export type PendingEmit = { payload: unknown } & ({ via: 'send'; name: TwoPartEventName } | { via: 'emit'; name: EventName });

/**
 * Emit a batch of collected events. ALWAYS call this after the surrounding
 * `dataSource.transaction(...)` resolves — never inside it. In-order, and each
 * event keeps the dispatch method it was collected with.
 */
export async function flushPendingEmits(events: KFEventEmitterV2, pending: readonly PendingEmit[]): Promise<void> {
  for (const e of pending) {
    if (e.via === 'send') {
      await events.sendMessage(e.name, e.payload);
    } else {
      events.emit(e.name, e.payload);
    }
  }
}
