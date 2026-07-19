import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../types.js';
import { vertexIdString } from '../zod-helpers.js';

// Schema bounds mirror the engine clamps (runner src/engine/error-policy.ts:
// maxTries 2-5, waitBetweenTriesMs 0-5000) so the model gets range feedback at
// call time instead of a silent clamp at run time. errorPolicy is a RESERVED
// node.data key (framework-owned), which is why set_field_value rejects it and
// this dedicated tool exists.
const ErrorPolicy = z
  .object({
    retryOnFail: z.boolean().optional(),
    maxTries: z.number().int().min(2).max(5).optional(),
    waitBetweenTriesMs: z.number().int().min(0).max(5000).optional(),
    onError: z.enum(['stop', 'continue']).optional(),
  })
  .strict();
const Input = z.object({ vertexId: vertexIdString(), errorPolicy: ErrorPolicy }).strict();
const Output = z.object({ applied: z.boolean() });

export const setErrorPolicyTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.SET_ERROR_POLICY,
  description:
    "Set the per-vertex failure policy (node.data.errorPolicy) on one step of the working flow. Use when the user asks for retries ('try a few times'), continue-on-error ('keep going even if this step fails'), or stop-on-failure semantics on a SPECIFIC step. Fields: retryOnFail (boolean), maxTries (2-5, TOTAL attempts incl. the first, default 3), waitBetweenTriesMs (0-5000, default 1000), onError ('stop' halts the run on final failure — the default; 'continue' marks the step FAILED_HANDLED, skips its data-dependents, and lets the rest of the run continue). Replaces the whole errorPolicy object on that vertex. Do NOT build error-handler/halt node chains for a plain retry-then-stop ask — this policy is the canonical mechanism.",
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: false,
  surfaces: ['flow'],
  requiredPermissions: PermissionENUM.FLOW_EDIT,
  handler: (args, ctx) =>
    Promise.resolve().then(() => {
      const graph = ctx.workingFlowData!;
      const node = graph.nodes.find((n) => n.id === args.vertexId);
      if (!node) throw new Error(`vertex not found: ${args.vertexId}`);
      (node.data as Record<string, unknown>).errorPolicy = args.errorPolicy;
      return { applied: true };
    }),
};
