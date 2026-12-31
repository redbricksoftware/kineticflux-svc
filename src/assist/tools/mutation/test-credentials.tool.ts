import { z } from 'zod';
import { BadRequestException, HttpException, MethodNotAllowedException, NotFoundException } from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import { AssistToolNameENUM, CredentialTestStatusENUM, PermissionENUM } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../types.js';
import { redactSecretsFromText } from './secret-pattern-detector.js';
import { resolveCredsRefs, secretRefused, type VariableRefResolverLike } from './resolve-creds-refs.js';

// A field value is `string | number` (numbers accommodate numeric schema fields like
// SFTP `port: 22`) OR a `{ variableName }` reference returned by
// request_user_input(kind:secret). Secrets collected from the user only ever exist as
// references on the model side, so the model passes those references here; they are
// dereferenced to real values on the server before the vendor probe.
const VariableRefSchema = z.object({ variableName: z.string() }).strict();
const Input = z
  .object({
    vendor: z.string(),
    fields: z.record(z.string(), z.union([z.string(), z.number(), VariableRefSchema])),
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
  validateAndRun(vendor: string, fields: Record<string, string | number>, organizationId?: string): Promise<{ status: CredentialTestStatusENUM; durationMs: number; reason?: string }>;
}

function isRateLimitError(err: unknown): boolean {
  if (err instanceof ThrottlerException) return true;
  if (err instanceof HttpException && err.getStatus() === 429) return true;
  return false;
}

export const testCredentialsTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.TEST_CREDENTIALS,
  description:
    'Probe vendor credentials with a non-persistent authenticated read. Pass `fields` keyed by the EXACT field `key`s from get_credential_schema, each value being the `{ variableName }` reference returned by request_user_input(kind:secret) for that field (non-secret fields like a port may be a raw string/number). The references are dereferenced to real values on the server — you never handle the raw secrets. Call this BEFORE create_connector_instance to confirm the credentials work; on a VERIFIED result, forward the returned status as lastTestStatus (plus the current timestamp as lastTestedAt) to create_connector_instance so the new instance starts life as verified.',
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: false,
  surfaces: ['flow'],
  requiredPermissions: PermissionENUM.CONNECTOR_MANAGE,
  handler: async (args, ctx) => {
    const registry = ctx.services.connectorRegistry as ConnectorRegistryServiceLike;
    try {
      // Dereference any { variableName } references into the real secret values,
      // org-scoped, on the server. The test adapter needs the real credentials to
      // perform the authenticated read; the references exist only to keep raw secrets
      // out of the model. Resolved plaintext is never returned to the model.
      const resolver = ctx.services.secretRefs as VariableRefResolverLike;
      const resolvedFields = (await resolveCredsRefs(ctx, args.fields, resolver)) as Record<string, string | number>;
      // Mirror the HTTP controller: `validateAndRun` gates on schema-driven
      // shape validation BEFORE invoking the test adapter. This catches
      // missing required fields and per-field type errors with a clean
      // 400-equivalent error result instead of letting the adapter blow up
      // on undefined inputs.
      const result = await registry.validateAndRun(args.vendor, resolvedFields, ctx.organizationId);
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
      const refused = secretRefused(err);
      if (refused) return refused;
      if (isRateLimitError(err)) {
        return {
          error: true as const,
          code: 'RATE_LIMITED',
          message: 'Credential testing is rate-limited. Wait a moment before retrying.',
        };
      }
      if (err instanceof NotFoundException) {
        // A { variableName } reference pointed at a SecretRef that does not exist
        // (or is inactive) in this org — surface it cleanly so the model re-collects
        // rather than bubbling a raw 404.
        return {
          error: true as const,
          code: 'CREDENTIAL_REF_NOT_FOUND',
          message: 'A referenced credential variable was not found. Re-collect the credentials via request_user_input (kind: secret).',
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
