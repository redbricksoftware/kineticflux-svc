import { z } from 'zod';
import { AssistToolNameENUM, ConnectorEnvironmentENUM, CredentialTestStatusENUM, PermissionENUM } from '@kineticflux/shared-dto';
import { ConflictException } from '@nestjs/common';
import type { ConnectorInstanceService } from '../../../connectors/services/connectorInstance.service.js';
import { AssistToolDefinition } from '../types.js';
import { deepScanForSecret } from './secret-pattern-detector.js';
import { resolveCredsRefs, type VariableRefResolverLike } from './resolve-creds-refs.js';

const Input = z
  .object({
    // Provide EITHER vendor (resolved server-side to the connectorId) OR an explicit
    // connectorId. vendor is preferred — the agent works in vendor slugs everywhere
    // else (get_credential_schema, list_connector_instances, the connectorInstance
    // picker), and there is no tool that hands back a connectorId for a vendor with no
    // existing instance. The handler requires at least one and rejects when both are absent.
    connectorId: z.string().uuid().optional(),
    vendor: z.string().min(1).optional(),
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

interface ConnectorInstancesServiceLike extends Pick<ConnectorInstanceService, 'resolveConnectorIdByVendor'> {
  create(organizationId: string, dto: Omit<z.infer<typeof Input>, 'vendor'> & { connectorId: string }, actorUserId: string): ReturnType<ConnectorInstanceService['create']>;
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
    'Create a new connector instance with credentials. The credentials are written to Vault automatically. Returns the new connectorInstanceId for use with set_field_value on a CONNECTOR_INSTANCE input. ' +
    "Pass `vendor` (the slug, e.g. 'adp', 's3' — same one you used for get_credential_schema / list_connector_instances); the connectorId is resolved server-side. " +
    'Provide `credsJson` keyed by the EXACT field `key`s from get_credential_schema (do NOT rename or remap them), each value being the `{ variableName }` reference returned by request_user_input(kind:secret) for that field. The references are dereferenced to the real secret values on the server before storage — you never handle the raw secrets. ' +
    'NEVER pass a raw secret (API key, token, password, PEM block) inside credsJson — raw secret-shaped strings are rejected; collect credentials via request_user_input(kind:secret) and reference them by { variableName }. ' +
    'Optionally supply environment (defaults to PRODUCTION) and lastTestStatus/lastTestedAt if you separately called test_credentials.',
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: false,
  surfaces: ['flow'],
  requiredPermissions: PermissionENUM.CONNECTOR_MANAGE,
  handler: async (args, ctx) => {
    // Defense-in-depth (P0.1): the model must collect credentials via
    // request_user_input, not inline them here. Reject any raw secret-shaped
    // string in the MODEL-supplied credsJson so it never reaches Vault/logs through
    // this path. Runs BEFORE ref-resolution: { variableName } references are exempt
    // (see secret-pattern-detector), real inlined secrets are caught.
    if (args.credsJson && deepScanForSecret(args.credsJson)) {
      throw new Error('credsJson contains a raw secret-shaped value. Collect credentials via request_user_input (kind: secret) and pass the { variableName } reference instead of the raw secret.');
    }

    // SVC-SEC-153: metadata is model-supplied and rides `...rest` into the DTO, landing
    // in the connector instance's PLAINTEXT metadata column (never Vault). A confused or
    // prompt-injected model passing metadata:{ apiKey:'sk-…' } would persist a credential
    // unencrypted, visible to the DB/read-replica and any endpoint returning instance
    // metadata. Same defense-in-depth gate as credsJson: reject raw secret-shaped values.
    if (args.metadata && deepScanForSecret(args.metadata)) {
      throw new Error('metadata contains a raw secret-shaped value. metadata is stored unencrypted — never put credentials there; collect them via request_user_input (kind: secret) and pass the { variableName } references in credsJson.');
    }

    const svc = ctx.services.connectorInstances as ConnectorInstancesServiceLike;

    // Resolve the connectorId. Prefer an explicit connectorId; otherwise resolve from
    // the vendor slug. A vendor that is unknown (0 connectors) or ambiguous (>1, e.g.
    // the Google family) returns null — surface a structured error so the model can
    // retry with an explicit connectorId rather than guessing.
    let connectorId = args.connectorId;
    if (!connectorId) {
      if (!args.vendor) {
        return { error: true as const, code: 'CONNECTOR_REF_REQUIRED', message: 'Provide either vendor or connectorId.' };
      }
      const resolved = await svc.resolveConnectorIdByVendor(args.vendor);
      if (!resolved) {
        return { error: true as const, code: 'VENDOR_NOT_RESOLVED', message: `Could not resolve a single connector for vendor "${args.vendor}". Pass an explicit connectorId.` };
      }
      connectorId = resolved;
    }

    // Dereference any { variableName } credential references into the real plaintext
    // values, org-scoped, on the server. The connector envelope and validateCredsShape
    // both require real string values; the references exist only to keep raw secrets out
    // of the model during collection. Resolved plaintext is never returned to the model.
    let credsJson = args.credsJson;
    if (credsJson) {
      const resolver = ctx.services.secretRefs as VariableRefResolverLike;
      credsJson = await resolveCredsRefs(ctx.organizationId, credsJson, resolver);
    }

    // Strip the assist-only `vendor` discriminator before handing the DTO to the
    // service, which keys off connectorId.
    const { vendor: _vendor, ...rest } = args;
    void _vendor;
    const dto = { ...rest, connectorId, ...(credsJson ? { credsJson } : {}) };

    try {
      const instance = await svc.create(ctx.organizationId, dto, ctx.actorUserId);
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
