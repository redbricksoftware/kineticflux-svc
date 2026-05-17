import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Flow, FlowVersion, Organization } from '@kineticflux/shared-dto';
import { PlatformFlowDetailDTO, PlatformFlowListDTO, PlatformFlowRowDTO } from '../dto/platformFlows.dto';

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
  /** Raw alias for standardFields.updatedDate */
  updatedDate: Date;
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
      .select('f.flowId', 'flowId')
      .addSelect('f.name', 'name')
      .addSelect('f.organizationId', 'organizationId')
      .addSelect('o.name', 'organizationName')
      .addSelect('o.externalOrgId', 'externalOrgId')
      .addSelect('f.isActive', 'isActive')
      // standardFields is an embedded entity; TypeORM exposes the column as 'updatedDate'
      .addSelect('f.standardFields.updatedDate', 'updatedDate')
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
      qb.andWhere('LOWER(f.name) LIKE :s', { s: `%${input.search.toLowerCase()}%` });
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
    }));

    const nextCursor = hasMore ? items[items.length - 1].updatedAt : null;
    return { items, nextCursor };
  }

  async getFlowDetail(orgId: string, flowId: string): Promise<PlatformFlowDetailDTO> {
    const flow = await this.flows.findOne({
      where: { flowId, organizationId: orgId },
      relations: ['organization'],
    });
    if (!flow) {
      throw new NotFoundException(`Flow ${flowId} not found.`);
    }

    const versionId = flow.publishedVersionId ?? flow.draftVersionId;
    const version = versionId
      ? await this.versions.findOne({ where: { flowVersionId: versionId } })
      : null;

    const updatedDate = flow.standardFields?.updatedDate;

    return {
      flowId: flow.flowId,
      name: flow.name,
      organizationId: flow.organizationId,
      organizationName: flow.organization?.name ?? '',
      externalOrgId: flow.organization?.externalOrgId ?? null,
      data: (version?.data as Record<string, unknown> | null) ?? null,
      updatedAt: updatedDate instanceof Date ? updatedDate.toISOString() : new Date(0).toISOString(),
    };
  }
}
