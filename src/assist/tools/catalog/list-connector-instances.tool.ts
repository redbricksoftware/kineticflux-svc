import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../types.js';

const Input = z
  .object({
    vendor: z.string().optional(),
  })
  .strict();

const InstanceItem = z.object({
  connectorInstanceId: z.string(),
  name: z.string(),
  vendor: z.string(),
  connectorDisplayName: z.string(),
  lastUsedAt: z.string().nullable(),
  enabled: z.boolean(),
});

const Output = z.object({ instances: z.array(InstanceItem) });

interface ConnectorInstanceRow {
  connectorInstanceId: string;
  name: string;
  lastUsedAt: Date | null;
  enabled: boolean;
  connector: {
    vendor: string;
    displayName: string;
  };
}

interface ConnectorInstancesServiceLike {
  listForOrg(organizationId: string): Promise<ConnectorInstanceRow[]>;
}

export const listConnectorInstancesTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.LIST_CONNECTOR_INSTANCES,
  description:
    "List connector instances available in the current organization, optionally filtered by vendor (e.g. 's3', 'slack', 'sftp'). Use this BEFORE create_connector_instance to check for an existing connection the user may want to reuse. One with `enabled: false` is switched off and every run with it fails: never put it into a flow. Tell the user that it is off, so that they can switch it on or choose another.",
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: true,
  mcpPermissions: PermissionENUM.FLOW_READ,
  mcpExtraInputSchema: z.object({ organizationId: z.string().uuid() }),
  surfaces: ['flow', 'org'],
  requiredPermissions: PermissionENUM.FLOW_READ,
  handler: async (args, ctx) => {
    const svc = ctx.services.connectorInstances as ConnectorInstancesServiceLike;
    let rows = await svc.listForOrg(ctx.organizationId);

    // Optional vendor filter
    if (args.vendor) {
      const vendor = args.vendor;
      rows = rows.filter((r) => r.connector.vendor === vendor);
    }

    // Sort: lastUsedAt DESC NULLS LAST, then name ASC
    rows.sort((a, b) => {
      const aTime = a.lastUsedAt ? a.lastUsedAt.getTime() : null;
      const bTime = b.lastUsedAt ? b.lastUsedAt.getTime() : null;
      if (aTime !== null && bTime !== null) return bTime - aTime;
      if (aTime !== null) return -1; // a has date, b is null -> a comes first
      if (bTime !== null) return 1; // b has date, a is null -> b comes first
      return a.name.localeCompare(b.name); // both null: sort by name ASC
    });

    const instances = rows.map((r) => ({
      connectorInstanceId: r.connectorInstanceId,
      name: r.name,
      vendor: r.connector.vendor,
      connectorDisplayName: r.connector.displayName,
      lastUsedAt: r.lastUsedAt ? r.lastUsedAt.toISOString() : null,
      enabled: r.enabled,
    }));

    return { instances };
  },
};
