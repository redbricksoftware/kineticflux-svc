import { z } from 'zod';
import { BadRequestException, HttpException, MethodNotAllowedException } from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import { AssistToolNameENUM, CredentialTestStatusENUM, PermissionENUM } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../types.js';
import { redactSecretsFromText } from './secret-pattern-detector.js';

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
  validateAndRun(vendor: string, fields: Record<string, string | number>): Promise<{ status: CredentialTestStatusENUM; durationMs: number; reason?: string }>;
}

function isRateLimitError(err: unknown): boolean {
  if (err instanceof ThrottlerException) return true;
  if (err instanceof HttpException && err.getStatus() === 429) return true;
  return false;
}

export const testCredentialsTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.TEST_CREDENTIALS,
  description:
    'Probe vendor credentials with a non-persistent authenticated read. Call this BEFORE create_connector_instance to confirm the credentials work; on a VERIFIED result, forward the returned status as lastTestStatus (plus the current timestamp as lastTestedAt) to create_connector_instance so the new instance starts life as verified.',
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: false,
  surfaces: ['flow'],
  requiredPermissions: PermissionENUM.CONNECTOR_MANAGE,
  handler: async (args, ctx) => {
    const registry = ctx.services.connectorRegistry as ConnectorRegistryServiceLike;
    try {
      // Mirror the HTTP controller: `validateAndRun` gates on schema-driven
      // shape validation BEFORE invoking the test adapter. This catches
      // missing required fields and per-field type errors with a clean
      // 400-equivalent error result instead of letting the adapter blow up
      // on undefined inputs.
      const result = await registry.validateAndRun(args.vendor, args.fields);
      // svc-05-F3 / svc-06-F4: scrub the adapter-supplied `reason` string before
      // returning it to the model/SSE channel. Vendor error bodies can echo
      // submitted credential values (e.g. "invalid token <value>"). Run through
      // redactSecretsDeep so any secret-shaped substring is replaced with the
      // sentinel. If the reason itself IS the sentinel after redaction (entire
      // string was a secret) replace it with a generic message.
      let safeReason: string | undefined;
      if (result.reason !== undefined) {
        // svc-05-F3 / svc-06-F4: scan the reason string token-by-token so that
        // vendor error messages that echo a submitted credential value (e.g.
        // "invalid token AKIA…") are scrubbed before reaching the model/SSE.
        safeReason = redactSecretsFromText(result.reason);
      }
      return {
        status: result.status,
        durationMs: result.durationMs,
        ...(safeReason !== undefined ? { reason: safeReason } : {}),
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
