import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import { cardName } from '../card-name.js';
import type { AssistToolDefinition } from '../types.js';
import { DEFAULT_AUTONOMY_CAPS } from '../../services/assist-autonomy-caps.js';

const MAX_GOAL = 500;

const inputSchema = z.object({ goal: z.string().min(1).max(MAX_GOAL).optional() }).strict();
const outputSchema = z.object({ started: z.literal(true) }).strict();

export const beginAutonomousFixTool: AssistToolDefinition<z.infer<typeof inputSchema>, z.infer<typeof outputSchema>> = {
  name: AssistToolNameENUM.BEGIN_AUTONOMOUS_FIX,
  description:
    "Start an autonomous fix session. With the user's up-front approval, run test runs and apply SAFE config fixes (set_field on non-secret fields) on your own, WITHOUT asking before each fix, until the flow passes or you hit the automatic limit. Call this FIRST when the user asks you to fix the flow autonomously / by yourself / keep trying until it works. Secrets, connectors, structural/graph changes, test runs with a step that sends, creates, changes or deletes something, production runs and publishing ALWAYS still require the user.",
  inputSchema,
  outputSchema,
  surfaces: ['flow'],
  mcpReadOnly: false,
  requiredPermissions: [PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_EDIT],
  consequence: 'confirm',
  confirmationSummary: (a, ctx) => ({
    title: 'Fix this flow autonomously?',
    // LOW-3: quote the ORG-resolved cap (falls back to the platform default only
    // when ctx carries no resolved caps, e.g. a lightweight test ctx) so the
    // number matches what the loop will actually enforce for this org.
    detail: `I'll run test runs and apply safe configuration fixes on my own${a.goal ? ` (goal: ${cardName(a.goal, MAX_GOAL)})` : ''}, up to ${ctx.autonomyCaps?.maxSelfDrivenRuns ?? DEFAULT_AUTONOMY_CAPS.maxSelfDrivenRuns} attempts, without asking before each change. The test runs use the live connections of this flow. If a step can send, create, change or delete something, I'll ask you before each test run. I'll also ask you for any missing credentials, and I won't run in production or publish. You can undo all changes to the flow afterward.`,
  }),
  handler: () => Promise.resolve({ started: true as const }),
};
