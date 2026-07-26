import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { z } from 'zod';
import { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { McpServerFlow } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.entity';
import { MCP_GET_RUN_RESULT_TOOL, MCP_LIST_FLOWS_TOOL, MCP_LIST_RUNS_TOOL } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.constants';
import { McpServerModeENUM } from '@kineticflux/shared-dto/enums/mcpServer.enum';
import { McpServerFlowKindENUM } from '@kineticflux/shared-dto/enums/mcpServerFlow.enum';
import { Flow } from '@kineticflux/shared-dto/runs/flow.entity';
import { FlowVersion } from '@kineticflux/shared-dto/runs/flowVersion.entity';
import { flowInterfaceInputsToZod } from '@kineticflux/shared-dto/utils/flowIoToZod';
import type { FlowInterfaceDTO } from '@kineticflux/shared-dto/runs/flowInterface.dto';

export interface ResolvedTool {
  toolName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  flowId: string;
  publishedVersionId: string;
}

export function slugifyToolName(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/^([0-9])/, 't$1');
  return base.length ? base : 'tool';
}

/**
 * Companion tool names `McpServerRuntimeController.callTool` routes directly
 * to `McpServerDispatchService` BEFORE any flow-derived tool lookup (finding
 * #5). A flow whose derived slug or admin-set override collides with one of
 * these would make `tools/list` advertise a duplicate name (MCP protocol
 * violation) and permanently shadow the flow tool — every `tools/call` for
 * that name would resolve to the companion handler, not the flow, with no
 * admin-facing error. Seeded into `resolveToolset`'s dedup `used` set below
 * so a colliding DERIVED name gets suffixed like any other collision;
 * `McpServerManagementService.assignFlow` additionally REJECTS an explicit
 * override equal to one of these outright (belt-and-suspenders — the dedup
 * here is a safety net, not the primary gate).
 */
export const RESERVED_TOOL_NAMES: ReadonlySet<string> = new Set([MCP_GET_RUN_RESULT_TOOL, MCP_LIST_FLOWS_TOOL, MCP_LIST_RUNS_TOOL]);

/**
 * Single source of truth for a virtual MCP server's advertised toolset.
 * Consumed by BOTH `tools/list` and `tools/call` (call resolves
 * `toolName -> flowId` through this same function — no drift, spec D §5).
 */
@Injectable()
export class McpServerToolsetService {
  private readonly logger = new Logger(McpServerToolsetService.name);

  constructor(
    @InjectRepository(McpServerFlow, 'read') private readonly assignRead: Repository<McpServerFlow>,
    @InjectRepository(Flow, 'read') private readonly flowRead: Repository<Flow>,
    @InjectRepository(FlowVersion, 'read') private readonly versionRead: Repository<FlowVersion>,
  ) {}

  async resolveToolset(server: McpServer): Promise<ResolvedTool[]> {
    const assignments = await this.assignRead.find({ where: { mcpServerId: server.mcpServerId } });
    const excludeIds = new Set(assignments.filter((a) => a.kind === McpServerFlowKindENUM.EXCLUDE).map((a) => a.flowId));
    const includeByFlow = new Map(assignments.filter((a) => a.kind === McpServerFlowKindENUM.INCLUDE).map((a) => [a.flowId, a]));

    // candidate flowIds
    let candidateFlows: Flow[];
    if (server.mode === McpServerModeENUM.SELECTED) {
      const includedIds = [...includeByFlow.entries()].filter(([, a]) => a.enabled).map(([id]) => id);
      candidateFlows = includedIds.length ? await this.flowRead.find({ where: includedIds.map((flowId) => ({ flowId, organizationId: server.organizationId })) }) : [];
    } else {
      // ALL_EXCEPT: every org flow minus EXCLUDE (INCLUDE rows are override carriers only)
      candidateFlows = (await this.flowRead.find({ where: { organizationId: server.organizationId } })).filter((f) => !excludeIds.has(f.flowId));
    }

    // Batch-load published interfaces in ONE query (spec §5: "two indexed reads" — this
    // service runs on every tools/list + tools/call, and ALL_EXCEPT candidates = every
    // org flow, so an N+1 findOne-per-flow loop is not acceptable).
    const versionIds = [...new Set(candidateFlows.map((f) => f.publishedVersionId).filter((id): id is string => !!id))];
    // select projection: only `flowVersionId` (map key) and `flowInterface`
    // (the eligibility/schema source below) are ever read from these rows —
    // `data` is the full jsonb flow graph and is never touched here, so
    // fetching it on every tools/list + tools/call would be pure waste.
    const versions = versionIds.length ? await this.versionRead.find({ where: { flowVersionId: In(versionIds) }, select: { flowVersionId: true, flowInterface: true } }) : [];
    const versionById = new Map(versions.map((v) => [v.flowVersionId, v]));

    // filter to published + callable
    const eligible: Array<{ flow: Flow; version: FlowVersion; iface: FlowInterfaceDTO; assignment?: McpServerFlow; publishedVersionId: string }> = [];
    for (const flow of candidateFlows) {
      const publishedVersionId = flow.publishedVersionId;
      if (!publishedVersionId) continue;
      const version = versionById.get(publishedVersionId);
      const iface = version?.flowInterface;
      if (!version || !iface || iface.callable !== true) continue;
      const assignment = includeByFlow.get(flow.flowId);
      if (server.mode === McpServerModeENUM.SELECTED && assignment && !assignment.enabled) continue;
      eligible.push({ flow, version, iface, assignment, publishedVersionId });
    }

    // deterministic dedup by flowId asc
    eligible.sort((a, b) => a.flow.flowId.localeCompare(b.flow.flowId));
    // Pre-seed with the reserved companion names (finding #5) so a derived or
    // overridden name that collides with one is treated exactly like any
    // other collision — suffixed away, never allowed to shadow the companion
    // handler.
    const used = new Set<string>(RESERVED_TOOL_NAMES);
    const tools: ResolvedTool[] = [];
    for (const { flow, iface, assignment, publishedVersionId } of eligible) {
      let inputSchema: Record<string, unknown>;
      try {
        inputSchema = z.toJSONSchema(flowInterfaceInputsToZod(iface.inputs), { target: 'draft-7' });
        // Q3 (FLOWIO-TYPES-FU): truthful optionality. This schema describes what a
        // CALLER must supply, not the parsed (post-default) shape. zod's `required`
        // (in EITHER io mode) reflects the parsed shape — a field with a default is
        // always present after parsing (via .prefault(), see flowIoFieldToZod), so
        // zod marks it required and omits the default, which is untruthful for a
        // tool-input schema the caller may legitimately omit it from. `io: 'input'`
        // does not fix this cleanly either: every STRING/NUMBER/BOOLEAN field is
        // wrapped in `z.preprocess()` for coercion (flowIoFieldToZod), and zod
        // treats a preprocess's `optin` as unconditionally "optional" — under
        // `io: 'input'` that swallows truly-required fields too (verified: an
        // all-preprocessed shape loses its ENTIRE `required` array). So: derive
        // `required`/`default` directly from the flow interface's OWN
        // required/default flags — the actual source of truth — rather than
        // trusting either zod io mode. A field is required iff `required===true`
        // AND it has no default (a default always makes omission safe, regardless
        // of `required`, since `.prefault()` never fails on an absent value).
        const properties = inputSchema.properties as Record<string, Record<string, unknown>> | undefined;
        const requiredNames: string[] = [];
        for (const f of iface.inputs) {
          if (f.default !== undefined) {
            if (properties?.[f.name]) properties[f.name].default = f.default;
          } else if (f.required) {
            requiredNames.push(f.name);
          }
        }
        if (requiredNames.length > 0) inputSchema.required = requiredNames;
        else delete inputSchema.required;
      } catch (err) {
        // Malformed stamped interface: advertise nothing rather than an untruthful
        // "anything" schema, and never 500 the whole toolset for one bad flow. Derived
        // BEFORE name assignment so a skipped tool never reserves its slug (a healthy
        // flow that would otherwise collide keeps the unsuffixed name).
        this.logger.warn(`Skipping MCP tool for flow ${flow.flowId}: interface schema derivation failed (${(err as Error).message})`);
        continue;
      }
      let name = assignment?.toolName ?? slugifyToolName(flow.name);
      if (used.has(name)) {
        let n = 2;
        while (used.has(`${name}_${n}`)) n++;
        name = `${name}_${n}`;
      }
      used.add(name);
      tools.push({
        toolName: name,
        description: assignment?.toolDescription ?? flow.description ?? flow.name,
        inputSchema,
        flowId: flow.flowId,
        publishedVersionId,
      });
    }
    return tools;
  }
}
