import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { McpServerFlow } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.entity';
import { McpServerToolName } from '@kineticflux/shared-dto/mcp-server/mcpServerToolName.entity';
import { MCP_GET_RUN_RESULT_TOOL, MCP_LIST_FLOWS_TOOL, MCP_LIST_RUNS_TOOL } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.constants';
import { McpServerModeENUM } from '@kineticflux/shared-dto/enums/mcpServer.enum';
import { McpServerFlowKindENUM } from '@kineticflux/shared-dto/enums/mcpServerFlow.enum';
import { Flow } from '@kineticflux/shared-dto/runs/flow.entity';
import { FlowVersion } from '@kineticflux/shared-dto/runs/flowVersion.entity';
import { evaluateFlowToolEligibility } from '../../flows/services/flowInterfaceSchema.util.js';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';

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

/** `varchar(64)` on both `mcp_server_flows.toolName` and `mcp_server_tool_names.toolName`. */
const MAX_TOOL_NAME_LEN = 64;

/**
 * Clamp a candidate name so `<base>_<n>` still fits the column. Truncating the
 * BASE (not the suffix) keeps the disambiguating counter intact — the loop in
 * `resolveToolset` relies on `_2`, `_3`, … actually differing.
 */
function clampToolName(base: string, suffix: string): string {
  return `${base.slice(0, MAX_TOOL_NAME_LEN - suffix.length)}${suffix}`;
}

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
    @InjectRepository(McpServerToolName, 'read') private readonly toolNameRead: Repository<McpServerToolName>,
    @InjectRepository(McpServerToolName) private readonly toolNameWrite: Repository<McpServerToolName>,
    @InjectRepository(Flow, 'read') private readonly flowRead: Repository<Flow>,
    @InjectRepository(FlowVersion, 'read') private readonly versionRead: Repository<FlowVersion>,
  ) {}

  async resolveToolset(server: McpServer): Promise<ResolvedTool[]> {
    const [assignments, reservations] = await Promise.all([this.assignRead.find({ where: { mcpServerId: server.mcpServerId } }), this.toolNameRead.find({ where: { mcpServerId: server.mcpServerId } })]);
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

    // Filter to exposable flows through the SHARED predicate — the same call
    // `McpServerManagementService.evaluateEligibility`/`assertCallable` make,
    // so `GET /:id/eligible-flows` can never report a flow eligible that is
    // then missing from tools/list.
    const eligible: Array<{ flow: Flow; assignment?: McpServerFlow; inputSchema: Record<string, unknown>; publishedVersionId: string }> = [];
    for (const flow of candidateFlows) {
      const assignment = includeByFlow.get(flow.flowId);
      if (server.mode === McpServerModeENUM.SELECTED && assignment && !assignment.enabled) continue;

      const verdict = evaluateFlowToolEligibility(flow, versionById.get(flow.publishedVersionId ?? ''));
      if (!verdict.eligible) {
        // An unpublished/non-callable flow is an ordinary, expected miss — the
        // admin sees it as such on the eligible-flows read. SCHEMA_UNDERIVABLE
        // is not: the flow WAS exposable when it was authored and went dark on
        // its own when the I/O vocabulary tightened under it, so it gets a
        // counter and a WARN (FLOWIO-TYPES-FU f). Surfaced for platform admins
        // by `GET /platform/flow-interface-health`.
        if (verdict.reason === 'SCHEMA_UNDERIVABLE') {
          KFMetrics.flowInterfaceUnderivable.add(1, { surface: 'mcp_toolset' });
          this.logger.warn(`MCP tool omitted: flow interface schema not derivable`, {
            organizationId: server.organizationId,
            mcpServerId: server.mcpServerId,
            flowId: flow.flowId,
            reason: verdict.reason,
            detail: verdict.detail,
          });
        }
        continue;
      }
      eligible.push({ flow, assignment, inputSchema: verdict.inputSchema, publishedVersionId: verdict.publishedVersionId });
    }

    const { nameByFlow, unreserved } = this.assignToolNames(eligible, assignments, reservations);
    if (unreserved.length) await this.persistReservations(server, unreserved);

    // deterministic order by flowId asc (matches the assignment order above)
    return eligible
      .slice()
      .sort((a, b) => a.flow.flowId.localeCompare(b.flow.flowId))
      .map(({ flow, assignment, inputSchema, publishedVersionId }) => ({
        toolName: nameByFlow.get(flow.flowId)!,
        description: assignment?.toolDescription ?? flow.description ?? flow.name,
        inputSchema,
        flowId: flow.flowId,
        publishedVersionId,
      }));
  }

  /** By flow, the names that this server has given out, also of flows that are no tool at the moment. */
  async reservedNames(server: McpServer): Promise<Map<string, string>> {
    const rows = await this.toolNameRead.find({ where: { mcpServerId: server.mcpServerId } });
    return new Map(rows.map((r) => [r.flowId, r.toolName]));
  }

  /**
   * Assign every eligible flow its tool name, PINNING any name the pairing
   * already owns.
   *
   * The de-dup suffix used to be positional over the currently-eligible set,
   * which made a flow's advertised name a function of the whole server's
   * membership: fix and republish one long-broken flow and it re-enters,
   * shifting `foo_2` onto a flow an MCP client had already saved as `foo`.
   * Two persisted sources pin a name instead — the admin's explicit
   * `mcp_server_flows.toolName` override, and the auto-assigned
   * `mcp_server_tool_names.toolName` reservation. Only a pairing with neither
   * draws a fresh name, and it then reserves it, so no name a client has ever
   * seen moves because of another flow.
   *
   * Reservations held by flows that are NOT currently eligible still occupy
   * their name. That is deliberate: releasing it would let a newcomer take it
   * and force the original flow onto a different name when it recovers, which
   * is precisely the reshuffle this exists to prevent.
   */
  private assignToolNames(eligible: ReadonlyArray<{ flow: Flow }>, assignments: readonly McpServerFlow[], reservations: readonly McpServerToolName[]): { nameByFlow: Map<string, string>; unreserved: Array<{ flowId: string; toolName: string }> } {
    const pinned = new Map<string, string>();
    const used = new Set<string>(RESERVED_TOOL_NAMES);

    /** Take `desired` for this flow, suffixing if something already holds it. */
    const claim = (flowId: string, desired: string): string => {
      const already = pinned.get(flowId);
      if (already) return already;
      const base = desired.slice(0, MAX_TOOL_NAME_LEN);
      let name = base;
      if (used.has(name)) {
        let n = 2;
        while (used.has(clampToolName(base, `_${n}`))) n++;
        name = clampToolName(base, `_${n}`);
      }
      used.add(name);
      pinned.set(flowId, name);
      return name;
    };

    // PERSISTED names claim before any freshly-derived slug does, so a new flow
    // can never take a name another pairing already owns. Overrides go first,
    // and a pairing carrying one normally ALSO holds the matching reservation
    // row (McpServerManagementService.assignFlow writes both in one
    // transaction so `uq_mstn_server_toolname` arbitrates override and
    // auto-assigned claims alike) — `claim`'s already-pinned short-circuit
    // collapses the two into one name, so seeing both is the ordinary state,
    // not a conflict. They disagree only across a read-replica lag window or
    // for a pairing overridden before that transaction shipped; the override
    // wins either way. Each loop walks flowId-sorted so the outcome is
    // identical on every pod.
    const byFlowId = <T extends { flowId: string }>(rows: readonly T[]): T[] => [...rows].sort((a, b) => a.flowId.localeCompare(b.flowId));
    for (const row of byFlowId(assignments)) if (row.toolName) claim(row.flowId, row.toolName);
    for (const row of byFlowId(reservations)) claim(row.flowId, row.toolName);

    const nameByFlow = new Map<string, string>();
    const unreserved: Array<{ flowId: string; toolName: string }> = [];
    for (const { flow } of [...eligible].sort((a, b) => a.flow.flowId.localeCompare(b.flow.flowId))) {
      const pin = pinned.get(flow.flowId);
      nameByFlow.set(flow.flowId, pin ?? claim(flow.flowId, slugifyToolName(flow.name)));
      if (!pin) unreserved.push({ flowId: flow.flowId, toolName: nameByFlow.get(flow.flowId)! });
    }
    return { nameByFlow, unreserved };
  }

  /**
   * Freeze newly-assigned names. `ON CONFLICT DO NOTHING` covers both unique
   * indexes, so a peer pod that raced us to the same pairing (or to the same
   * name) simply wins — its row is equally valid and the loser converges on
   * the next resolve. The winner may equally be an admin's override claim
   * (`McpServerManagementService.assignFlow` registers those here too), which
   * SHOULD beat a speculative auto-assignment: skipping the row leaves the
   * flow re-deriving a suffixed name, whereas landing it would have handed
   * the admin's chosen name to the wrong flow.
   *
   * Best-effort by design: this runs on a read path (`tools/list` /
   * `tools/call`) and a write failure must not fail the call. The names
   * returned to THIS caller are still correct; they are merely not yet
   * frozen, and the next resolve retries. The counter is the signal that a
   * server's names are staying unstable.
   */
  private async persistReservations(server: McpServer, rows: ReadonlyArray<{ flowId: string; toolName: string }>): Promise<void> {
    try {
      await this.toolNameWrite
        .createQueryBuilder()
        .insert()
        .into(McpServerToolName)
        .values(rows.map((r) => ({ mcpServerId: server.mcpServerId, flowId: r.flowId, toolName: r.toolName })))
        .orIgnore()
        .execute();
    } catch (err) {
      KFMetrics.mcpToolNameReservationFailed.add(1);
      this.logger.warn(`MCP tool-name reservation failed — names may reshuffle on a later build`, {
        organizationId: server.organizationId,
        mcpServerId: server.mcpServerId,
        count: rows.length,
        error: (err as Error).message,
      });
    }
  }
}
