import { z } from 'zod';
import { BadRequestException, HttpException, MethodNotAllowedException } from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import { AssistToolNameENUM, CredentialTestStatusENUM } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../types';

const Input = z
  .object({
    vendor: z.string(),
    // Field values are `string | number` to accommodate numeric-typed schema
    // fields (e.g. SFTP `port: 22`). The registry's validateFieldsShape gate
    // performs the final per-vendor coercion.
    fields: z.record(z.string(), z.union([z.string(), z.number()])),
  })
  .strict();

const Output = z.union([
  z.object({
    status: z.nativeEnum(CredentialTestStatusENUM),
    durationMs: z.number(),
    reason: z.string().optional(),
  }),
  z.object({
    error: z.literal(true),
    code: z.string(),
    message: z.string(),
  }),
]);

interface ConnectorRegistryServiceLike {
  validateFieldsShape(vendor: string, fields: Record<string, unknown>): void;
  run(
    vendor: string,
    fields: Record<string, string | number>,
  ): Promise<{ status: CredentialTestStatusENUM; durationMs: number; reason?: string }>;
}

function isRateLimitError(err: unknown): boolean {
  if (err instanceof ThrottlerException) return true;
  if (err instanceof HttpException && err.getStatus() === 429) return true;
  return false;
}

export const testCredentialsTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.TEST_CREDENTIALS,
  description:
    "Probe vendor credentials with a non-persistent authenticated read. Call this BEFORE create_connector_instance to confirm the credentials work; on a VERIFIED result, forward the returned status as lastTestStatus (plus the current timestamp as lastTestedAt) to create_connector_instance so the new instance starts life as verified.",
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: false,
  surface: 'flow',
  handler: async (args, ctx) => {
    const registry = ctx.services.connectorRegistry as ConnectorRegistryServiceLike;
    try {
      // Mirror the HTTP controller: gate on schema-driven shape validation
      // BEFORE invoking the test adapter. This catches missing required fields
      // and per-field type errors with a clean 400-equivalent error result
      // instead of letting the adapter blow up on undefined inputs.
      registry.validateFieldsShape(args.vendor, args.fields);
      const result = await registry.run(args.vendor, args.fields);
      return {
        status: result.status,
        durationMs: result.durationMs,
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
      };
    } catch (err) {
      if (isRateLimitError(err)) {
        return {
          error: true as const,
          code: 'RATE_LIMITED',
          message: 'Credential testing is rate-limited. Wait a moment before retrying.',
        };
      }
      if (err instanceof BadRequestException) {
        return {
          error: true as const,
          code: 'INVALID_FIELDS',
          message: err.message,
        };
      }
      if (err instanceof MethodNotAllowedException) {
        return {
          error: true as const,
          code: 'VENDOR_NOT_TESTABLE',
          message: `Vendor "${args.vendor}" does not support credential testing.`,
        };
      }
      throw err;
    }
  },
};
