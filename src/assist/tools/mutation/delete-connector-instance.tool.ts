import { z } from 'zod';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../types.js';

const Input = z
  .object({
    connectorInstanceId: z.string().uuid(),
  })
  .strict();

const Output = z.union([
  z.object({
    deleted: z.literal(true),
  }),
  z.object({
    error: z.literal(true),
    code: z.string(),
    message: z.string(),
  }),
]);

interface ConnectorInstancesServiceLike {
  delete(organizationId: string, connectorInstanceId: string, actorUserId: string): Promise<void>;
}

function extractConflictBody(err: ConflictException): { code?: string; message?: string } {
  const body = err.getResponse();
  if (typeof body === 'object' && body !== null) {
    return body;
  }
  return {};
}

export const deleteConnectorInstanceTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.DELETE_CONNECTOR_INSTANCE,
  description:
    'DESTRUCTIVE: permanently remove a connector instance and its associated SecretRef. Confirm with the user via request_user_input before invoking. Deletion is rejected with an IN_USE error if any flow currently references the instance — disable the instance or remove the references first.',
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: false,
  surfaces: ['flow'],
  requiredPermissions: PermissionENUM.CONNECTOR_MANAGE,
  consequence: 'confirm',
  // SEC-147: confirmationSummary runs synchronously (no DB access) — like the other
  // by-id tools (cancel_run/rerun_run/run_flow_by_id) we interpolate the raw id rather
  // than resolving a display name; the model already knows the name from list_connector_instances.
  confirmationSummary: (a) => ({
    title: 'Delete connector instance',
    detail: `Permanently delete connector instance ${a.connectorInstanceId} and revoke its stored credentials with the provider. This cannot be undone.`,
  }),
  handler: async (args, ctx) => {
    const svc = ctx.services.connectorInstances as ConnectorInstancesServiceLike;
    try {
      await svc.delete(ctx.organizationId, args.connectorInstanceId, ctx.actorUserId);
      return { deleted: true as const };
    } catch (err) {
      if (err instanceof ConflictException) {
        const body = extractConflictBody(err);
        // Translate the service's IN_USE conflict into a friendlier tool-shaped error.
        if (body.code === 'CONNECTOR_INSTANCE_IN_USE') {
          return {
            error: true as const,
            code: 'IN_USE',
            message: typeof body.message === 'string' ? body.message : 'Cannot delete — this instance is still referenced by one or more flows.',
          };
        }
        return {
          error: true as const,
          code: typeof body.code === 'string' ? body.code : 'CONFLICT',
          message: typeof body.message === 'string' ? body.message : 'Delete failed due to a conflict.',
        };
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
