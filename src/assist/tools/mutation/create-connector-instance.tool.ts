import { z } from 'zod';
import { AssistToolNameENUM, ConnectorEnvironmentENUM, CredentialTestStatusENUM, PermissionENUM } from '@kineticflux/shared-dto';
import { ConflictException } from '@nestjs/common';
import { AssistToolDefinition } from '../types.js';
import { deepScanForSecret } from './secret-pattern-detector.js';

const Input = z
  .object({
    connectorId: z.string().uuid(),
    name: z.string().min(1),
    credsJson: z.record(z.string(), z.unknown()).optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    secretRefId: z.string().uuid().optional(),
    environment: z.nativeEnum(ConnectorEnvironmentENUM).optional(),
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

interface ConnectorInstanceRow {
  connectorInstanceId: string;
  name: string;
  connector: { vendor: string };
}

interface ConnectorInstancesServiceLike {
  create(organizationId: string, dto: z.infer<typeof Input>, actorUserId: string): Promise<ConnectorInstanceRow>;
}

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

export const createConnectorInstanceTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.CREATE_CONNECTOR_INSTANCE,
  description:
    "Create a new connector instance with credentials. The credentials are written to Vault automatically. Returns the new connectorInstanceId for use with set_field_value on a CONNECTOR_INSTANCE input. When setting a CONNECTOR_INSTANCE-typed input, the value must be a UUID returned by list_connector_instances or create_connector_instance or request_user_input. Optionally supply environment (defaults to PRODUCTION) and lastTestStatus/lastTestedAt if you've separately called test_credentials. NEVER pass a raw secret (API key, token, password) inside credsJson — credentials MUST be collected from the user via request_user_input (kind: secret) and referenced by the { variableName } it returns; raw secret-shaped strings in credsJson are rejected.",
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: false,
  surfaces: ['flow'],
  requiredPermissions: PermissionENUM.CONNECTOR_MANAGE,
  handler: async (args, ctx) => {
    // Defense-in-depth (P0.1): the model must collect credentials via
    // request_user_input, not inline them here. Reject any raw secret-shaped
    // string in credsJson so it never reaches Vault/logs through this path.
    if (args.credsJson && deepScanForSecret(args.credsJson)) {
      throw new Error('credsJson contains a raw secret-shaped value. Collect credentials via request_user_input (kind: secret) and pass the { variableName } reference instead of the raw secret.');
    }
    const svc = ctx.services.connectorInstances as ConnectorInstancesServiceLike;
    try {
      const instance = await svc.create(ctx.organizationId, args, ctx.actorUserId);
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
      throw err;
    }
  },
};
