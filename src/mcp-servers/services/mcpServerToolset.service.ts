import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { z } from 'zod';
import { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { McpServerFlow } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.entity';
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
 * Single source of truth for a virtual MCP server's advertised toolset.
 * Consumed by BOTH `tools/list` and `tools/call` (call resolves
 * `toolName -> flowId` through this same function — no drift, spec D §5).
 */
@Injectable()
export class McpServerToolsetService {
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
    const versions = versionIds.length ? await this.versionRead.find({ where: { flowVersionId: In(versionIds) } }) : [];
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
    const used = new Set<string>();
    const tools: ResolvedTool[] = [];
    for (const { flow, iface, assignment, publishedVersionId } of eligible) {
      let name = assignment?.toolName ?? slugifyToolName(flow.name);
      if (used.has(name)) {
        let n = 2;
        while (used.has(`${name}_${n}`)) n++;
        name = `${name}_${n}`;
      }
      used.add(name);
      const inputSchema = z.toJSONSchema(flowInterfaceInputsToZod(iface.inputs), { target: 'draft-7' }) as Record<string, unknown>;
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
