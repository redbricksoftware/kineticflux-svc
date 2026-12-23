import { z } from 'zod';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { AssistToolNameENUM, ConnectorEnvironmentENUM, CredentialTestStatusENUM, PermissionENUM } from '@kineticflux/shared-dto';
import { SECRET_REENTRY_REQUIRED } from '../../../connectors/utils/newAddress.util.js';
import type { ConnectorInstanceService } from '../../../connectors/services/connectorInstance.service.js';
import { AssistToolDefinition } from '../types.js';
import { deepScanForSecret } from './secret-pattern-detector.js';
import { resolveCredsRefs, secretRefused, type VariableRefResolverLike } from './resolve-creds-refs.js';

const Input = z
  .object({
    connectorInstanceId: z.string().uuid(),
    name: z.string().min(1).optional(),
    environment: z.nativeEnum(ConnectorEnvironmentENUM).optional(),
    credsJson: z.record(z.string(), z.unknown()).optional(),
    lastTestStatus: z.nativeEnum(CredentialTestStatusENUM).optional(),
    lastTestedAt: z.string().datetime().optional(),
  })
  .strict();

const Output = z.union([
  z.object({
    connectorInstanceId: z.string(),
    name: z.string(),
    vendor: z.string(),
  }),
  z.object({
    error: z.literal(true),
    code: z.string(),
    message: z.string(),
  }),
]);

interface UpdateDTO {
  name?: string;
  environment?: ConnectorEnvironmentENUM;
  credsJson?: Record<string, unknown>;
  lastTestStatus?: CredentialTestStatusENUM;
  lastTestedAt?: string;
}

type ConnectorInstancesServiceLike = Pick<ConnectorInstanceService, 'update'>;

function extractConflictCode(err: unknown): string | undefined {
  if (err instanceof ConflictException) {
    const body = err.getResponse();
    if (typeof body === 'object' && body !== null && typeof (body as { code?: unknown }).code === 'string') {
      return (body as { code: string }).code;
    }
    return 'CONFLICT';
  }
  return undefined;
}

export const updateConnectorInstanceTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.UPDATE_CONNECTOR_INSTANCE,
  description:
    'Update an existing connector instance (rename, change environment, rotate credentials, or stamp lastTestStatus/lastTestedAt). Omitting credsJson leaves the existing credentials in Vault untouched; passing credsJson rotates them (the old SecretRef is soft-deleted and a new one is written). Pair credsJson rotations with a fresh test_credentials call and forward the result as lastTestStatus+lastTestedAt. NEVER pass a raw secret (API key, token, password) inside credsJson — credentials MUST be collected from the user via request_user_input (kind: secret) and referenced by the { variableName } it returns; raw secret-shaped strings in credsJson are rejected.',
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: false,
  surfaces: ['flow'],
  requiredPermissions: PermissionENUM.CONNECTOR_MANAGE,
  handler: async (args, ctx) => {
    // Defense-in-depth (P0.1): reject any raw secret-shaped string in credsJson
    // — credentials must be collected via request_user_input, not inlined here.
    if (args.credsJson && deepScanForSecret(args.credsJson)) {
      throw new Error('credsJson contains a raw secret-shaped value. Collect credentials via request_user_input (kind: secret) and pass the { variableName } reference instead of the raw secret.');
    }
    const svc = ctx.services.connectorInstances as ConnectorInstancesServiceLike;

    // Dereference any { variableName } credential references into the real plaintext
    // values, org-scoped, on the server — mirrors create_connector_instance
    // (create-connector-instance.tool.ts). A rotation payload references a
    // freshly-collected secret by { variableName }; without this the literal
    // "{variableName}" string would be written to Vault as the "rotated" credential
    // (SVC-BUG-187). The connector envelope and validateCredsShape both require real
    // string values; the reference exists only to keep raw secrets out of the model
    // during collection. Resolved plaintext is never returned to the model.
    let credsJson = args.credsJson;
    if (credsJson) {
      try {
        const resolver = ctx.services.secretRefs as VariableRefResolverLike;
        credsJson = await resolveCredsRefs(ctx, credsJson, resolver);
      } catch (err) {
        const refused = secretRefused(err);
        if (refused) return refused;
        // Scoped to the resolve step only (kept separate from the svc.update
        // try/catch below, which already maps NotFoundException to NOT_FOUND for a
        // different meaning — the connectorInstanceId itself missing). An
        // unresolvable/malformed { variableName } ref is a model input error, not a
        // server fault — surface it as a structured INVALID_FIELDS result instead of
        // an uncaught 500 so the model can re-collect and retry.
        if (err instanceof NotFoundException || err instanceof BadRequestException) {
          return {
            error: true as const,
            code: 'INVALID_FIELDS',
            message: err.message,
          };
        }
        throw err;
      }
    }

    // Build a DTO containing only defined keys so undefined-vs-omitted semantics
    // pass through cleanly to ConnectorInstanceService.update.
    const dto: UpdateDTO = {};
    if (args.name !== undefined) dto.name = args.name;
    if (args.environment !== undefined) dto.environment = args.environment;
    if (credsJson !== undefined) dto.credsJson = credsJson;
    if (args.lastTestStatus !== undefined) dto.lastTestStatus = args.lastTestStatus;
    if (args.lastTestedAt !== undefined) dto.lastTestedAt = args.lastTestedAt;

    try {
      const instance = await svc.update(ctx.organizationId, args.connectorInstanceId, dto, ctx.actorUserId);
      return {
        connectorInstanceId: instance.connectorInstanceId,
        name: instance.name,
        vendor: instance.connector.vendor,
      };
    } catch (err) {
      const conflictCode = extractConflictCode(err);
      if (conflictCode) {
        const body = (err as ConflictException).getResponse() as { message?: string };
        return {
          error: true as const,
          code: conflictCode,
          message: typeof body.message === 'string' ? body.message : 'Name conflict — choose a different name.',
        };
      }
      if (err instanceof BadRequestException) {
        const body = err.getResponse() as { code?: unknown; message?: unknown };
        if (body.code === SECRET_REENTRY_REQUIRED) return { error: true as const, code: SECRET_REENTRY_REQUIRED, message: String(body.message) };
      }
      if (err instanceof NotFoundException) {
        return {
          error: true as const,
          code: 'NOT_FOUND',
          message: `Connector instance ${args.connectorInstanceId} not found.`,
        };
      }
      throw err;
    }
  },
};
