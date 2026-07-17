import { TriggerKindENUM } from '@kineticflux/shared-dto';

// Supported trigger components Assist can list/add. Webhook-first; SCHEDULE is now
// supported via generic.schedule_trigger. QUEUE/POLLING are enum-declared in shared-dto
// but the runtime can't fire them yet, so they are intentionally absent — Assist must
// never add a trigger that won't run.
// The componentId strings MUST match runner's trigger manifests, which are keyed
// `${vendor}.${componentName}` (see runner manifestOf) — e.g. the ADP trigger
// (vendor 'adp', componentName 'adp_trigger') has manifest componentId
// `adp.adp_trigger`, NOT the bare `adp_trigger`. node.data.componentId stores the
// SAME dotted id whether the trigger is added from the palette or by Assist, so the
// bare slugs used here previously silently filtered ADP/Slack out of list_triggers/
// add_trigger/generate_flow (the agent then fell back to an extra generic webhook).
// svc TriggerSyncService keys on these same dotted ids — keep the two lists in sync.
export const WEBHOOK_TRIGGER_COMPONENT_ID = 'generic.webhook_trigger';
export const SCHEDULE_TRIGGER_COMPONENT_ID = 'generic.schedule_trigger';

export const TRIGGER_KIND_BY_COMPONENT_ID: Readonly<Record<string, TriggerKindENUM>> = {
  [WEBHOOK_TRIGGER_COMPONENT_ID]: TriggerKindENUM.WEBHOOK,
  'generic.manual_trigger': TriggerKindENUM.MANUAL,
  [SCHEDULE_TRIGGER_COMPONENT_ID]: TriggerKindENUM.SCHEDULE,
  'slack.slack_events_trigger': TriggerKindENUM.WEBHOOK,
  'adp.adp_trigger': TriggerKindENUM.WEBHOOK,
  // Callable/sub-flow/MCP-tool entry point: invoked on demand (API, parent flow, agent)
  // with typed inputs — no scheduler/webhook. MANUAL is the on-demand kind (mirrors
  // generic.manual_trigger). Needed so list_triggers/add_trigger/generate_flow can place it.
  'generic.flow_input_trigger': TriggerKindENUM.MANUAL,
};

export const TRIGGER_COMPONENT_IDS: readonly string[] = Object.keys(TRIGGER_KIND_BY_COMPONENT_ID);

export function isTriggerComponentId(id: string): boolean {
  return Object.prototype.hasOwnProperty.call(TRIGGER_KIND_BY_COMPONENT_ID, id);
}
