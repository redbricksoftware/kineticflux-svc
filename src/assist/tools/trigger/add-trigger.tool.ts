import { z } from 'zod';
import { AssistToolNameENUM, compileScheduleSpec, FlowNode, PermissionENUM, TriggerKindENUM, uuidv7 } from '@kineticflux/shared-dto';
import { COMPONENT_NODE_TYPE } from '@kineticflux/shared-dto/components/component-node.dto';
import { CONNECTOR_WEBHOOK_TRIGGER_INDEX, SecretProvenanceENUM } from '../../../triggers/services/connectorWebhookTriggers.js';
import type { AssistToolDefinition } from '../types.js';
import { SCHEDULE_TRIGGER_COMPONENT_ID, TRIGGER_COMPONENT_IDS, TRIGGER_KIND_BY_COMPONENT_ID, WEBHOOK_TRIGGER_COMPONENT_ID, isTriggerComponentId } from './trigger-catalog.js';
import { resolveComponentNotesSafely } from '../shared/resolve-component-notes.js';

const inputSchema = z
  .object({
    componentId: z.string().min(1),
    position: z.object({ x: z.number(), y: z.number() }).optional(),
    requireSignature: z.boolean().optional(),
    schedule: z
      .object({
        frequency: z.enum(['minutes', 'hourly', 'daily', 'weekly', 'monthly']),
        interval: z.number().int().positive().optional(),
        // SVC-BUG-200: the previous regex `^\d{1,2}:\d{2}$` accepted out-of-range values like
        // "99:99" that passed the tool but threw in parseTime at flow save — the tool reported
        // success + a false scheduleEcho while the flow never fired. Constrain to real 24h HH:MM.
        atTime: z
          .string()
          .regex(/^([01]?\d|2[0-3]):[0-5]\d$/, 'atTime must be a valid 24-hour "HH:MM" (00:00–23:59), e.g. "09:00"')
          .optional(),
        daysOfWeek: z.array(z.enum(['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'])).optional(),
        dayOfMonth: z.number().int().min(1).max(31).optional(),
        // SVC-BUG-200: reject a free-text timezone at tool time (it otherwise threw in
        // validateScheduleFloor/cronNext at save). A real IANA zone constructs an Intl formatter;
        // an invalid one throws a RangeError → we surface a clear tool error instead of a silent
        // save failure.
        timezone: z
          .string()
          .refine(
            (tz) => {
              try {
                new Intl.DateTimeFormat('en-US', { timeZone: tz });
                return true;
              } catch {
                return false;
              }
            },
            { message: 'timezone must be a valid IANA zone, e.g. "America/New_York" or "UTC"' },
          )
          .optional(),
        overlapPolicy: z.enum(['SKIP', 'ALLOW']).optional(),
        priorityTier: z.enum(['HIGH', 'DEFAULT', 'LOW']).optional(),
      })
      // What the save cannot compile it leaves out without an error, and the flow never fires (svc-017-02).
      .superRefine((schedule, refinement) => {
        try {
          compileScheduleSpec(schedule);
        } catch (e) {
          refinement.addIssue({ code: 'custom', message: (e as Error).message });
        }
      })
      .optional(),
  })
  .strict();
const outputSchema = z.object({
  vertexId: z.string(),
  credentialsHint: z.string(),
  scheduleEcho: z.string().optional(),
  // FLOWIO-TYPES review: mirrors add_node's ASSIST-NOTES-1 field — the placed
  // trigger's DB-merged aiSystemPromptNotes ride back on the SAME call so the
  // model gets the component's authoritative setup instructions (e.g.
  // generic.flow_input_trigger's field type vocabulary) without a separate
  // get_component_schema lookup. null when the component has no notes or a
  // transient metadata read failed — placement must still succeed.
  aiSystemPromptNotes: z.string().nullable(),
});

const WEBHOOK_HINT = "The webhook URL and signing key are generated when the flow is saved/published. Open the flow's Trigger settings panel to copy them — they are shown once. Never ask the user to paste a secret into the chat.";
const VENDOR_SECRET_HINT =
  "This vendor makes the signing secret itself, so kineticflux shows none. After the save, the user registers the webhook URL from the flow's Trigger settings panel with the vendor, copies the vendor's signing secret and enters it in that panel. Until then every event is refused. Never ask the user to paste a secret into the chat.";
const NO_CRED_HINT = 'This trigger needs no credentials.';

function formatScheduleEcho(s: NonNullable<z.infer<typeof inputSchema>['schedule']>): string {
  const tz = s.timezone ?? 'UTC';
  const at = s.atTime ?? '00:00';
  switch (s.frequency) {
    case 'minutes':
      return `Runs every ${s.interval ?? 1} minute(s) (${tz}).`;
    case 'hourly':
      return `Runs hourly${s.interval && s.interval > 1 ? ` (every ${s.interval} hours)` : ''} at minute ${at.split(':')[1] ?? '00'} (${tz}).`;
    case 'daily':
      return `Runs daily at ${at} (${tz}).`;
    case 'weekly':
      return `Runs weekly on ${(s.daysOfWeek ?? []).join(', ') || 'the selected day(s)'} at ${at} (${tz}).`;
    case 'monthly':
      return `Runs monthly on day ${s.dayOfMonth ?? 1} at ${at} (${tz}).`;
  }
}

export const addTriggerTool: AssistToolDefinition<z.infer<typeof inputSchema>, z.infer<typeof outputSchema>> = {
  name: AssistToolNameENUM.ADD_TRIGGER,
  description:
    "Add a trigger that starts this flow. Pass a trigger componentId from list_triggers (e.g. generic.webhook_trigger). For webhooks, set requireSignature to require a signed body. The webhook URL appears in the flow's Trigger settings panel after save; `credentialsHint` of the result says who makes the signing secret — never put a secret in the chat. Returns the new vertexId. For a scheduled trigger, pass componentId generic.schedule_trigger and a schedule object (frequency + time + timezone) — schedules need no secret and start firing only after the flow is PUBLISHED.",
  inputSchema,
  outputSchema,
  surfaces: ['flow'],
  mcpReadOnly: false,
  requiredPermissions: PermissionENUM.FLOW_EDIT,
  handler: async (args, ctx) => {
    if (!isTriggerComponentId(args.componentId)) {
      throw new Error(`"${args.componentId}" is not a trigger we can add yet. Supported triggers: [${TRIGGER_COMPONENT_IDS.join(', ')}]. (Queue/polling triggers are not supported yet.)`);
    }
    const manifests = (ctx.services.components as { listManifests: () => Array<{ componentId: string }> }).listManifests();
    if (!manifests.find((m) => m.componentId === args.componentId)) {
      throw new Error(`trigger component "${args.componentId}" is not registered in this deployment.`);
    }
    const id = uuidv7();
    const data: Record<string, unknown> = { componentId: args.componentId };
    if (args.componentId === WEBHOOK_TRIGGER_COMPONENT_ID) {
      // svc-07-F5: default to requireSignature=true for Assist-created webhooks.
      // The platform default (manual editor) is false, but LLM-built flows
      // tend to ship with open webhook ingress unless the user explicitly opts
      // out. Safer default: require a signed body. A caller that explicitly
      // passes requireSignature:false gets an unsigned webhook as requested.
      //
      // SECURITY POSTURE NOTE (for security-engineer review):
      // This differs from the platform-wide default (triggerSync.service.ts
      // raw===true gate). Assist-created webhooks will require signature by
      // default; manual editor will not. This is an intentional asymmetry.
      // Users who explicitly pass requireSignature:false still get unsigned
      // webhooks. Rotate / distribute the signing key via the Trigger settings
      // panel after flow save/publish.
      data.requireSignature = args.requireSignature ?? true;
    }
    if (args.componentId === SCHEDULE_TRIGGER_COMPONENT_ID) {
      if (!args.schedule) {
        throw new Error('Schedule triggers require a `schedule` object (at least { frequency }).');
      }
      // FLAT fields on node.data — these are the schedule component's declared
      // inputs (frequency/interval/atTime/daysOfWeek/dayOfMonth/timezone/
      // overlapPolicy/priorityTier), so they pass FlowGraphValidator.validateStructure.
      // Do NOT write `mode`: it is not a declared input (would trip UNKNOWN_INPUT
      // on save/publish), and TriggerSyncService defaults absent mode to 'structured'.
      Object.assign(data, { ...args.schedule });
    }
    const node: FlowNode = {
      id,
      type: COMPONENT_NODE_TYPE,
      position: args.position ?? { x: 80, y: 80 },
      data,
    };
    ctx.workingFlowData!.nodes.push(node);
    // Resolve AFTER the node is committed and via a non-throwing helper (same
    // pattern as add_node/ASSIST-NOTES-1) so an auxiliary metadata-read failure
    // can never turn a successful placement into a rejected call.
    const aiSystemPromptNotes = await resolveComponentNotesSafely(ctx, args.componentId);
    if (args.componentId === SCHEDULE_TRIGGER_COMPONENT_ID && args.schedule) {
      const credentialsHint = NO_CRED_HINT + ' The flow must be PUBLISHED for the schedule to start firing; your org may enforce a minimum interval (15 min by default).';
      return { vertexId: id, credentialsHint, scheduleEcho: formatScheduleEcho(args.schedule), aiSystemPromptNotes };
    }
    const vendorsSecret = CONNECTOR_WEBHOOK_TRIGGER_INDEX.get(args.componentId)?.signature.secretProvenance === SecretProvenanceENUM.VENDOR_MINTED;
    const credentialsHint = TRIGGER_KIND_BY_COMPONENT_ID[args.componentId] !== TriggerKindENUM.WEBHOOK ? NO_CRED_HINT : vendorsSecret ? VENDOR_SECRET_HINT : WEBHOOK_HINT;
    return { vertexId: id, credentialsHint, aiSystemPromptNotes };
  },
};
