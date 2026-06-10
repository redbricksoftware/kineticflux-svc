import { TriggerKindENUM } from '@kineticflux/shared-dto';

// Supported trigger components Assist can list/add. Webhook-first; SCHEDULE is now
// supported via generic.schedule_trigger. QUEUE/POLLING are enum-declared in shared-dto
// but the runtime can't fire them yet, so they are intentionally absent — Assist must
// never add a trigger that won't run.
// The componentId strings MUST match runner's trigger manifests AND the ids that
// svc TriggerSyncService keys on (it declares the same literals privately —
// generic.webhook_trigger, generic.manual_trigger, generic.schedule_trigger,
// slack_events_trigger, adp_trigger). Keep the two lists in sync if either changes.
export const WEBHOOK_TRIGGER_COMPONENT_ID = 'generic.webhook_trigger';
export const SCHEDULE_TRIGGER_COMPONENT_ID = 'generic.schedule_trigger';

export const TRIGGER_KIND_BY_COMPONENT_ID: Readonly<Record<string, TriggerKindENUM>> = {
  [WEBHOOK_TRIGGER_COMPONENT_ID]: TriggerKindENUM.WEBHOOK,
  'generic.manual_trigger': TriggerKindENUM.MANUAL,
  [SCHEDULE_TRIGGER_COMPONENT_ID]: TriggerKindENUM.SCHEDULE,
  slack_events_trigger: TriggerKindENUM.WEBHOOK,
  adp_trigger: TriggerKindENUM.WEBHOOK,
};

export const TRIGGER_COMPONENT_IDS: readonly string[] = Object.keys(TRIGGER_KIND_BY_COMPONENT_ID);

export function isTriggerComponentId(id: string): boolean {
  return Object.prototype.hasOwnProperty.call(TRIGGER_KIND_BY_COMPONENT_ID, id);
}
