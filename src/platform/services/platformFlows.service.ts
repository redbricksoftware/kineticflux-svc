import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Flow, FlowGraph, FlowVersion, Organization, User } from '@kineticflux/shared-dto';
import type { ComponentManifestDTO } from '@kineticflux/shared-dto';
import { hideSecretsInGraph } from '../../assist/tools/mutation/config-secrets.js';
import { COMPONENT_MANIFESTS_TOKEN } from '../../components/component.constants.js';
import { PlatformFlowDetailDTO, PlatformFlowListDTO, PlatformFlowRowDTO } from '../dto/platformFlows.dto.js';

export interface ListFlowsInput {
  limit: number;
  cursor?: string | null;
  organizationId?: string;
  connectorVendor?: string;
  isActive?: boolean;
  search?: string;
}

type RawFlowRow = {
  flowId: string;
  name: string;
  organizationId: string;
  organizationName: string;
  externalOrgId: string | null;
  isActive: boolean;
  updatedDate: Date;
  lastEditedByUserId: string | null;
  lastEditedByEmail: string | null;
  /** Parsed jsonb from FlowVersion.data; null when no version exists. */
  graphData: FlowGraph | null;
};

/**
 * Non-connector vendors that represent built-in platform components.
 * Excluded from the `connectorVendors` field on every flow row.
 */
const NON_CONNECTOR_VENDORS = new Set(['system', 'core', 'kineticflux']);

/**
 * Pure helper: derives the distinct set of SaaS connector vendors used by a
 * flow graph, sorted for stable output.
 *
 * - `null`/`undefined` graph (flow has no version) → `[]`
 * - Nodes with missing/unknown `componentId` are silently skipped
 * - `system`, `core`, and `kineticflux` vendors are excluded (non-connector)
 * - Duplicate vendors are deduplicated
 */
export function deriveConnectorVendors(data: FlowGraph | null | undefined, vendorByComponentId: Map<string, string>): string[] {
  if (!data?.nodes?.length) return [];
  const seen = new Set<string>();
  for (const node of data.nodes) {
    const componentId = (node.data as { componentId?: unknown })?.componentId;
    if (typeof componentId !== 'string') continue;
    const vendor = vendorByComponentId.get(componentId);
    if (!vendor || NON_CONNECTOR_VENDORS.has(vendor)) continue;
    seen.add(vendor);
  }
  return Array.from(seen).sort();
}

// ── Pagination cursor helpers ────────────────────────────────────────────────

interface FlowPaginationCursor {
  /** ISO 8601 timestamp */
  t: string;
  /** flowId tiebreaker */
  i: string;
}

function isFlowPaginationCursor(v: unknown): v is FlowPaginationCursor {
  return typeof v === 'object' && v !== null && typeof (v as Record<string, unknown>).t === 'string' && typeof (v as Record<string, unknown>).i === 'string';
}

function encodePaginationCursor(updatedDate: Date, flowId: string): string {
  return Buffer.from(JSON.stringify({ t: updatedDate.toISOString(), i: flowId })).toString('base64url');
}

function decodePaginationCursor(cursor: string): FlowPaginationCursor | null {
  try {
    const obj: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    return isFlowPaginationCursor(obj) ? obj : null;
  } catch {
    return null;
  }
}

@Injectable()
export class PlatformFlowsService {
  /** Maps `componentId` (e.g. `'slack.send-message'`) → vendor (e.g. `'slack'`). Built once at startup. */
  private readonly vendorByComponentId: Map<string, string>;

  constructor(
    @InjectRepository(Flow, 'read') private readonly flows: Repository<Flow>,
    @InjectRepository(FlowVersion, 'read') private readonly versions: Repository<FlowVersion>,
    @Inject(COMPONENT_MANIFESTS_TOKEN) private readonly manifests: ReadonlyArray<ComponentManifestDTO>,
  ) {
    this.vendorByComponentId = new Map(manifests.map((m) => [m.componentId, m.vendor]));
  }

  async listFlows(input: ListFlowsInput): Promise<PlatformFlowListDTO> {
    // Precompute the set of componentIds that match the requested connectorVendor
    // (case-sensitive match to the catalog value). Used for SQL filter pushdown.
    let connectorVendorComponentIds: string[] | null = null;
    if (input.connectorVendor) {
      connectorVendorComponentIds = [];
      for (const [cid, v] of this.vendorByComponentId) {
        if (v === input.connectorVendor) connectorVendorComponentIds.push(cid);
      }
      // Unknown vendor → no componentIds → result will be empty (EXISTS returns no rows).
    }

    const qb = this.flows
      .createQueryBuilder('f')
      .innerJoin(Organization, 'o', 'o.organizationId = f.organizationId')
      .leftJoin(User, 'u', 'u.userId = f.modifiedByUserId')
      // LEFT JOIN flow_versions so flows without any version still appear (graphData will be null).
      // COALESCE prefers the published version; falls back to draft per CLAUDE.md convention.
      .leftJoin(FlowVersion, 'fv', 'fv.flowVersionId = COALESCE(f.publishedVersionId, f.draftVersionId)')
      .select('f.flowId', 'flowId')
      .addSelect('f.name', 'name')
      .addSelect('f.organizationId', 'organizationId')
      .addSelect('o.name', 'organizationName')
      .addSelect('o.externalOrgId', 'externalOrgId')
      .addSelect('f.isActive', 'isActive')
      // standardFields is @Column(() => StandardFields, { prefix: false }) — columns live directly on flows
      .addSelect('f.updatedDate', 'updatedDate')
      .addSelect('f.flowId', 'flowIdForCursor')
      .addSelect('f.modifiedByUserId', 'lastEditedByUserId')
      .addSelect('u.emailOrUserName', 'lastEditedByEmail')
      // Postgres parses jsonb → JS object; null when fv row doesn't exist (LEFT JOIN miss).
      .addSelect('fv.data', 'graphData')
      // Exclude soft-deleted flows (StandardFields.deletedDate maps to "deletedDate"
      // column directly on the flows table because the prefix is false). TypeORM's
      // automatic soft-delete filtering does NOT apply when using createQueryBuilder
      // with raw joins, so we must add the predicate explicitly.
      .andWhere('f.deletedDate IS NULL')
      .orderBy('"updatedDate"', 'DESC')
      .addOrderBy('f.flowId', 'DESC')
      .limit(input.limit + 1);

    if (input.cursor) {
      // Composite (updatedDate, flowId) keyset cursor prevents silent row
      // skipping/duplication when two rows share the same updatedDate millisecond.
      // Both columns must order DESC so the row-value `<` comparison is coherent.
      const decoded = decodePaginationCursor(input.cursor);
      if (decoded) {
        qb.andWhere('(f."updatedDate", f."flowId") < (:cAt::timestamptz, :cId)', { cAt: decoded.t, cId: decoded.i });
      }
    }
    if (input.organizationId) {
      qb.andWhere('f.organizationId = :oid', { oid: input.organizationId });
    }
    if (input.isActive !== undefined) {
      qb.andWhere('f.isActive = :ia', { ia: input.isActive });
    }
    if (input.search) {
      // SECURITY (audit svc-platform-proxies HIGH-2): escape LIKE metacharacters so
      // a `%` or `_` in the search term can't broaden the match beyond intent.
      // Mirror the same `~` ESCAPE pattern used by OrganizationService.list.
      const escaped = input.search.toLowerCase().replace(/[~%_]/g, '~$&');
      qb.andWhere("LOWER(f.name) LIKE :s ESCAPE '~'", { s: `%${escaped}%` });
    }
    if (connectorVendorComponentIds !== null) {
      // Push the vendor filter into SQL via an EXISTS correlated subquery against
      // the jsonb nodes array. This keeps pagination + limit+1 semantics intact.
      // The vendor string itself is NOT used in SQL — only the pre-resolved
      // component id array is bound, preventing any injection via the vendor param.
      //
      // When connectorVendorComponentIds is empty (unknown vendor), the ANY(:cvIds)
      // expression evaluates to false for every row → empty result set, which is correct.
      //
      // COALESCE('')::text[] produces an empty array literal if cvIds is empty
      // so Postgres doesn't throw a type-inference error on an empty param.
      if (connectorVendorComponentIds.length === 0) {
        // Short-circuit: no component matches this vendor → no rows possible.
        qb.andWhere('1 = 0');
      } else {
        qb.andWhere(
          `EXISTS (
            SELECT 1
            FROM jsonb_array_elements(fv.data->'nodes') AS n
            WHERE n->'data'->>'componentId' = ANY(:cvIds)
          )`,
          { cvIds: connectorVendorComponentIds },
        );
      }
    }

    const rows = await qb.getRawMany<RawFlowRow>();
    const hasMore = rows.length > input.limit;
    const pageRows = hasMore ? rows.slice(0, input.limit) : rows;

    const items: PlatformFlowRowDTO[] = pageRows.map((r) => ({
      flowId: r.flowId,
      name: r.name,
      organizationId: r.organizationId,
      organizationName: r.organizationName,
      externalOrgId: r.externalOrgId ?? null,
      isActive: r.isActive,
      connectorVendors: deriveConnectorVendors(r.graphData, this.vendorByComponentId),
      updatedAt: r.updatedDate instanceof Date ? r.updatedDate.toISOString() : new Date(0).toISOString(),
      lastRunAt: null,
      lastRunStatus: null,
      lastEditedByUserId: r.lastEditedByUserId ?? null,
      lastEditedByEmail: r.lastEditedByEmail ?? null,
    }));

    const last = pageRows[pageRows.length - 1];
    const nextCursor = hasMore && last ? encodePaginationCursor(last.updatedDate instanceof Date ? last.updatedDate : new Date(0), last.flowId) : null;
    return { items, nextCursor };
  }

  async getFlowDetail(orgId: string, flowId: string): Promise<PlatformFlowDetailDTO> {
    const flow = await this.flows.findOne({
      where: { flowId, organizationId: orgId },
      relations: {
        organization: true,
      },
    });
    if (!flow) {
      throw new NotFoundException(`Flow ${flowId} not found.`);
    }

    const versionId = flow.publishedVersionId ?? flow.draftVersionId;
    const version = versionId ? await this.versions.findOne({ where: { flowVersionId: versionId } }) : null;

    const updatedDate = flow.standardFields?.updatedDate;

    return {
      flowId: flow.flowId,
      name: flow.name,
      organizationId: flow.organizationId,
      organizationName: flow.organization?.name ?? '',
      externalOrgId: flow.organization?.externalOrgId ?? null,
      // FlowGraph is now a sealed structural interface (decoupled from
      // @xyflow/react) without an index signature, so it is not directly
      // assignable to the DTO's Record<string, unknown>. The persisted graph
      // is a plain JSON object at runtime; widen via unknown.
      data: version?.data ? (hideSecretsInGraph(version.data, this.manifests) as unknown as Record<string, unknown>) : null,
      updatedAt: updatedDate instanceof Date ? updatedDate.toISOString() : new Date(0).toISOString(),
    };
  }
}
