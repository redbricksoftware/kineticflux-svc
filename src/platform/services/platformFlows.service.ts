import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Flow, FlowVersion, Organization, User } from '@kineticflux/shared-dto';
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
};

@Injectable()
export class PlatformFlowsService {
  constructor(
    @InjectRepository(Flow, 'read') private readonly flows: Repository<Flow>,
    @InjectRepository(FlowVersion, 'read') private readonly versions: Repository<FlowVersion>,
  ) {}

  async listFlows(input: ListFlowsInput): Promise<PlatformFlowListDTO> {
    const qb = this.flows
      .createQueryBuilder('f')
      .innerJoin(Organization, 'o', 'o.organizationId = f.organizationId')
      .leftJoin(User, 'u', 'u.userId = f.modifiedByUserId')
      .select('f.flowId', 'flowId')
      .addSelect('f.name', 'name')
      .addSelect('f.organizationId', 'organizationId')
      .addSelect('o.name', 'organizationName')
      .addSelect('o.externalOrgId', 'externalOrgId')
      .addSelect('f.isActive', 'isActive')
      // standardFields is @Column(() => StandardFields, { prefix: false }) — columns live directly on flows
      .addSelect('f.updatedDate', 'updatedDate')
      .addSelect('f.modifiedByUserId', 'lastEditedByUserId')
      .addSelect('u.emailOrUserName', 'lastEditedByEmail')
      .orderBy('"updatedDate"', 'DESC')
      .limit(input.limit + 1);

    if (input.cursor) {
      qb.andWhere('"updatedDate" < :cursor', { cursor: new Date(input.cursor) });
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
      connectorVendors: [],
      updatedAt: r.updatedDate instanceof Date ? r.updatedDate.toISOString() : new Date(0).toISOString(),
      lastRunAt: null,
      lastRunStatus: null,
      lastEditedByUserId: r.lastEditedByUserId ?? null,
      lastEditedByEmail: r.lastEditedByEmail ?? null,
    }));

    const nextCursor = hasMore ? items[items.length - 1].updatedAt : null;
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
      data: (version?.data as unknown as Record<string, unknown> | null) ?? null,
      updatedAt: updatedDate instanceof Date ? updatedDate.toISOString() : new Date(0).toISOString(),
    };
  }
}
