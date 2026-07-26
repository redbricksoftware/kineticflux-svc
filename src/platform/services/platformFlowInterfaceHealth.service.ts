import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { Flow, FlowVersion, Organization, Trigger, TriggerKindENUM } from '@kineticflux/shared-dto';
import type { FlowInterfaceDTO } from '@kineticflux/shared-dto/runs/flowInterface.dto';
import { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { McpServerFlow } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.entity';
import { McpServerModeENUM } from '@kineticflux/shared-dto/enums/mcpServer.enum';
import { McpServerFlowKindENUM } from '@kineticflux/shared-dto/enums/mcpServerFlow.enum';
import { deriveFlowInputSchema } from '../../flows/services/flowInterfaceSchema.util.js';
import { PlatformFlowInterfaceHealthListDTO, PlatformFlowInterfaceHealthRowDTO } from '../dto/platformFlowInterfaceHealth.dto.js';

export interface ListFlowInterfaceHealthInput {
  limit: number;
  cursor: string | null;
  organizationId?: string;
}

interface FlowRow {
  flowId: string;
  flowName: string;
  organizationId: string;
  organizationName: string;
  externalOrgId: string | null;
  publishedVersionId: string;
  flowInterface: FlowInterfaceDTO | null;
}

/**
 * How many published flows to pull from SQL per batch while filling a page.
 * Derivation is cheap (pure, in-process) but the jsonb interface column is not
 * free to ship, and underivable flows are RARE — a page may need many batches,
 * so each one stays a bounded, indexed keyset query rather than a full scan.
 */
const FLOW_FETCH_BATCH = 200;

/**
 * `GET /platform/flow-interface-health` — every flow whose PUBLISHED interface
 * no longer derives to a schema (FLOWIO-TYPES-FU f).
 *
 * These flows fail SILENTLY and there is no org-facing signal. A stamped
 * `flowInterface` was validated under the vocabulary in force the day it was
 * saved; when that vocabulary tightened (FLOWIO-TYPES made an
 * out-of-vocabulary field `type` throw instead of degrading to `z.unknown()`)
 * nothing revisited the rows already at rest. The flow's scheduled runs stop
 * firing (`FLOW_INTERFACE_SCHEMA_ERROR` skip) and its MCP tool disappears from
 * `tools/list`, each leaving only a log line. This read is the standing
 * inventory of that damage: it names the flows, the offending field, and
 * whether anything was actually depending on them.
 *
 * PLATFORM-ADMIN ONLY, and cross-org by construction — the whole point is to
 * find affected orgs that have not reported anything. Runs under
 * `withPlatformContext` (see the controller) so the tenant-scoped reads are
 * exempt from `installMissingOrgFilterGuard`.
 */
@Injectable()
export class PlatformFlowInterfaceHealthService {
  constructor(
    @InjectRepository(Flow, 'read') private readonly flows: Repository<Flow>,
    @InjectRepository(Trigger, 'read') private readonly triggers: Repository<Trigger>,
    @InjectRepository(McpServer, 'read') private readonly mcpServers: Repository<McpServer>,
    @InjectRepository(McpServerFlow, 'read') private readonly mcpServerFlows: Repository<McpServerFlow>,
  ) {}

  async list(input: ListFlowInterfaceHealthInput): Promise<PlatformFlowInterfaceHealthListDTO> {
    const cursorParts = input.cursor ? input.cursor.split('|') : null;
    let afterOrg = cursorParts ? cursorParts[0] : null;
    let afterFlow = cursorParts ? cursorParts[1] : null;

    const found: Array<Omit<PlatformFlowInterfaceHealthRowDTO, 'hasEnabledSchedule' | 'affectedMcpServerCount'>> = [];
    let hasMore = false;

    batches: for (;;) {
      const qb = this.flows
        .createQueryBuilder('f')
        .innerJoin(Organization, 'o', 'o.organizationId = f.organizationId')
        .innerJoin(FlowVersion, 'v', 'v.flowVersionId = f.publishedVersionId')
        .select('f.flowId', 'flowId')
        .addSelect('f.name', 'flowName')
        .addSelect('f.organizationId', 'organizationId')
        .addSelect('o.name', 'organizationName')
        .addSelect('o.externalOrgId', 'externalOrgId')
        .addSelect('v.flowVersionId', 'publishedVersionId')
        .addSelect('v.flowInterface', 'flowInterface')
        .where('f.deletedDate IS NULL')
        .orderBy('f.organizationId', 'ASC')
        .addOrderBy('f.flowId', 'ASC')
        .limit(FLOW_FETCH_BATCH);

      if (input.organizationId) qb.andWhere('f.organizationId = :oid', { oid: input.organizationId });
      if (afterOrg !== null && afterFlow !== null) {
        qb.andWhere('(f.organizationId > :ao OR (f.organizationId = :ao AND f.flowId > :af))', { ao: afterOrg, af: afterFlow });
      }

      const flowRows = await qb.getRawMany<FlowRow>();
      if (flowRows.length === 0) break;

      for (const fr of flowRows) {
        // Not callable = no declared inputs to derive. That is a normal flow,
        // not a broken one — only a flow that PROMISES a typed contract it can
        // no longer honour belongs on this list.
        if (fr.flowInterface?.callable !== true) continue;
        const derived = deriveFlowInputSchema(fr.flowInterface);
        if (derived.ok) continue;

        if (found.length === input.limit) {
          hasMore = true;
          break batches;
        }
        found.push({
          organizationId: fr.organizationId,
          organizationName: fr.organizationName,
          externalOrgId: fr.externalOrgId,
          flowId: fr.flowId,
          flowName: fr.flowName,
          publishedVersionId: fr.publishedVersionId,
          reason: 'SCHEMA_UNDERIVABLE',
          detail: derived.detail,
        });
      }

      const last = flowRows[flowRows.length - 1];
      afterOrg = last.organizationId;
      afterFlow = last.flowId;
      if (flowRows.length < FLOW_FETCH_BATCH) break;
    }

    const items = await this.annotateImpact(found);
    const nextCursor = hasMore && items.length > 0 ? `${items[items.length - 1].organizationId}|${items[items.length - 1].flowId}` : null;
    return { items, nextCursor };
  }

  /**
   * Add "is anything actually broken by this" to the page's rows. Two batched
   * queries over the page only (≤ `limit` flows), never per row — an
   * underivable interface with no schedule and no MCP server is a latent bug
   * an admin can deprioritise, while one with either is an active outage, and
   * that distinction is the reason to read this endpoint at all.
   */
  private async annotateImpact(rows: ReadonlyArray<Omit<PlatformFlowInterfaceHealthRowDTO, 'hasEnabledSchedule' | 'affectedMcpServerCount'>>): Promise<PlatformFlowInterfaceHealthRowDTO[]> {
    if (rows.length === 0) return [];
    const flowIds = [...new Set(rows.map((r) => r.flowId))];
    const orgIds = [...new Set(rows.map((r) => r.organizationId))];

    const [scheduleRows, servers, assignments] = await Promise.all([
      this.triggers.find({ where: { flowId: In(flowIds), kind: TriggerKindENUM.SCHEDULE, enabled: true }, select: { triggerId: true, flowId: true } }),
      this.mcpServers.find({ where: { organizationId: In(orgIds) }, select: { mcpServerId: true, organizationId: true, mode: true } }),
      this.mcpServerFlows.find({ where: { flowId: In(flowIds) } }),
    ]);

    const scheduledFlowIds = new Set(scheduleRows.map((t) => t.flowId));
    const serversByOrg = new Map<string, McpServer[]>();
    for (const s of servers) {
      const list = serversByOrg.get(s.organizationId);
      if (list) list.push(s);
      else serversByOrg.set(s.organizationId, [s]);
    }
    // key: `${mcpServerId}|${flowId}` — the pair is unique per uq_msf_server_flow.
    const assignmentByPair = new Map(assignments.map((a) => [`${a.mcpServerId}|${a.flowId}`, a]));

    return rows.map((r) => ({
      ...r,
      hasEnabledSchedule: scheduledFlowIds.has(r.flowId),
      // Mirrors McpServerToolsetService.resolveToolset's candidate selection:
      // ALL_EXCEPT takes every org flow that has no EXCLUDE row; SELECTED takes
      // only flows with an ENABLED INCLUDE row.
      affectedMcpServerCount: (serversByOrg.get(r.organizationId) ?? []).filter((s) => {
        const a = assignmentByPair.get(`${s.mcpServerId}|${r.flowId}`);
        if (a?.kind === McpServerFlowKindENUM.EXCLUDE) return false;
        return s.mode === McpServerModeENUM.ALL_EXCEPT || (a?.kind === McpServerFlowKindENUM.INCLUDE && a.enabled);
      }).length,
    }));
  }
}
