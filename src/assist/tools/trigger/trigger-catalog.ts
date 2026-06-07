// Supported trigger components Assist can list/add. Webhook-first; SCHEDULE/QUEUE/
// POLLING are enum-declared in shared-dto but the runtime can't fire them yet, so
// they are intentionally absent — Assist must never add a trigger that won't run.
// The componentId strings MUST match runner's trigger manifests AND the ids that
// svc TriggerSyncService.extract* keys on (generic.webhook_trigger, generic.manual_trigger,
// slack_events_trigger, adp_trigger).
export const WEBHOOK_TRIGGER_COMPONENT_ID = 'generic.webhook_trigger';

export const TRIGGER_KIND_BY_COMPONENT_ID: Readonly<Record<string, string>> = {
  [WEBHOOK_TRIGGER_COMPONENT_ID]: 'WEBHOOK',
  'generic.manual_trigger': 'MANUAL',
  slack_events_trigger: 'WEBHOOK',
  adp_trigger: 'WEBHOOK',
};

export const TRIGGER_COMPONENT_IDS: readonly string[] = Object.keys(TRIGGER_KIND_BY_COMPONENT_ID);

export function isTriggerComponentId(id: string): boolean {
  return Object.prototype.hasOwnProperty.call(TRIGGER_KIND_BY_COMPONENT_ID, id);
}
