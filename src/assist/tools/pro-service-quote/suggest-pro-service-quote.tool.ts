// svc/src/assist/tools/pro-service-quote/suggest-pro-service-quote.tool.ts
import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import { isProServiceQuotesEnabled } from '../../../shared/config/optionalServices.js';
import { AssistToolDefinition } from '../types.js';

const Input = z
  .object({
    reason: z.string().max(240),
  })
  .strict();

const Output = z.object({
  shown: z.literal(true),
  reason: z.string(),
});

export const suggestProServiceQuoteTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.SUGGEST_PRO_SERVICE_QUOTE,
  description:
    "Surface a Pro Service Quote suggestion card to the user. Use when the user explicitly asks for human help, says they're stuck, or hits the same error twice. " +
    'Provide a one-sentence reason. Calling this tool returns the suggestion to the user — do NOT keep iterating on the problem afterward.',
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: false,
  surfaces: ['flow'],
  isOffered: isProServiceQuotesEnabled,
  requiredPermissions: PermissionENUM.FLOW_READ,
  handler: (args) => {
    return Promise.resolve({ shown: true, reason: args.reason });
  },
};
