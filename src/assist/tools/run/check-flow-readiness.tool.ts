import { liveGraph } from '../../../flows/liveGraph.js';
import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import type { ReadinessError } from '../../../flows/services/flow.service.js';
import type { AssistToolDefinition, AssistToolWorkingFlowData } from '../types.js';
import { buildReadinessReport, ReadinessReportSchema, type ReadinessReport } from '../mutation/readiness-report.js';

// Local structural views of the facades this tool needs (ctx.services.* are typed `unknown`).
interface FlowsReadinessLike {
  collectReadiness(organizationId: string, graph: AssistToolWorkingFlowData): Promise<ReadinessError[]>;
}
interface ComponentsLike {
  listManifests: () => Array<{ componentId: string; displayName: string; inputs: Array<{ name: string; type: string; required?: boolean; displayName?: string; vendor?: string }> }>;
}

const inputSchema = z.object({}).strict();

export const checkFlowReadinessTool: AssistToolDefinition<z.infer<typeof inputSchema>, ReadinessReport> = {
  name: AssistToolNameENUM.CHECK_FLOW_READINESS,
  description:
    'Check whether the current flow is ready to run. Read-only — reports missing credentials/connectors, unset required fields, invalid values, broken template references, an AI tier that cannot be used, graph problems, and trigger issues as a structured checklist (ready=true when nothing is pending). Use it when the user asks what is missing, before a prod run, and in guided mode. It does NOT run the flow.',
  inputSchema,
  outputSchema: ReadinessReportSchema,
  surfaces: ['flow'],
  mcpReadOnly: false,
  requiredPermissions: PermissionENUM.FLOW_READ,
  handler: async (_args, ctx) => {
    const flows = ctx.services.flows as FlowsReadinessLike;
    const workingFlowData = ctx.workingFlowData!;
    const errors = await flows.collectReadiness(ctx.organizationId, workingFlowData);
    // As a run has it: a step from before a default changed is not asked for what only a new one needs.
    return buildReadinessReport(liveGraph(workingFlowData).graph, ctx.services.components as ComponentsLike, errors);
  },
};
