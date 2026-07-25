import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import type { AssistToolDefinition } from '../types.js';
import { capResult } from './cap-result.js';
import { redactSecretsDeep } from '../mutation/secret-pattern-detector.js';

const inputSchema = z.object({
  flowRunId: z.string().uuid(),
  vertexId: z.string().min(1),
});

export const getVertexOutputTool: AssistToolDefinition<z.infer<typeof inputSchema>, unknown> = {
  name: AssistToolNameENUM.GET_VERTEX_OUTPUT,
  description: 'Read the output of a specific vertex (node) from a completed flow run. Large outputs are truncated to 8 KB to protect context budget.',
  inputSchema,
  surfaces: ['flow', 'org'],
  mcpReadOnly: true,
  mcpPermissions: PermissionENUM.FLOW_READ,
  mcpExtraInputSchema: z.object({ organizationId: z.string().uuid(), flowId: z.string().uuid() }),
  requiredPermissions: PermissionENUM.FLOW_READ,
  // svc-07-F1: pass flowId so the lookup is constrained to the declared flow.
  // SVC-SEC-148/155: redact BEFORE capping. runInspector.getVertexOutput returns the
  // raw persisted run output (no scrubbing — unlike its sibling getError). If capResult
  // runs first, a >8 KB output is flattened to { truncated, preview } and the dispatcher's
  // downstream redactSecretsDeep can no longer see the embedded `"apiKey":"sk-…"` (the
  // whole preview string isn't secret-shaped and `preview` isn't a sensitive key), so it
  // reaches browser SSE + the conversation DB verbatim. Redacting the structured output
  // here — at the assist facade, leaving the REST run-inspector Output tab unchanged — then
  // capping closes the durable >8 KB hole and shrinks SVC-SEC-136's raw-to-model surface.
  handler: async (args, ctx) => capResult(redactSecretsDeep(await ctx.services.runInspector.getVertexOutput(ctx.organizationId, args.flowRunId, args.vertexId, { flowId: ctx.flowId }))),
};
