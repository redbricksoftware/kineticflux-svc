import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Flow, Organization } from '@kineticflux/shared-dto';
import { ComponentDriftService } from '../../component-drift/services/component-drift.service';
import { PlatformDriftListDTO, PlatformDriftRowDTO } from '../dto/platformDrift.dto';

export interface ListDriftInput {
  limit: number;
  cursor: string | null;
  organizationId?: string;
  componentName?: string;
  minVersionsBehind?: number;
}

interface FlowRow {
  flowId: string;
  flowName: string;
  organizationId: string;
  organizationName: string;
  externalOrgId: string | null;
}

@Injectable()
export class PlatformDriftService {
  constructor(
    @InjectRepository(Flow, 'read') private readonly flows: Repository<Flow>,
    private readonly drift: ComponentDriftService,
  ) {}

  async listDrift(input: ListDriftInput): Promise<PlatformDriftListDTO> {
    const minBehind = input.minVersionsBehind ?? 1;

    const qb = this.flows
      .createQueryBuilder('f')
      .innerJoin(Organization, 'o', 'o.organizationId = f.organizationId')
      .select('f.flowId', 'flowId')
      .addSelect('f.name', 'flowName')
      .addSelect('f.organizationId', 'organizationId')
      .addSelect('o.name', 'organizationName')
      .addSelect('o.externalOrgId', 'externalOrgId')
      .orderBy('f.organizationId', 'ASC')
      .addOrderBy('f.flowId', 'ASC');

    if (input.organizationId) {
      qb.andWhere('f.organizationId = :oid', { oid: input.organizationId });
    }

    const flowRows = await qb.getRawMany<FlowRow>();
    const cursorParts = input.cursor ? input.cursor.split('|') : null;

    const items: PlatformDriftRowDTO[] = [];
    let skipping = !!cursorParts;
    let hasMore = false;

    outer: for (const fr of flowRows) {
      let perFlow;
      try {
        perFlow = await this.drift.computeDrift(fr.organizationId, fr.flowId);
      } catch {
        continue;
      }

      for (const d of perFlow.drift) {
        const versionsBehind = d.liveVersion - d.stampedVersion;

        if (versionsBehind < minBehind) continue;
        if (input.componentName && !d.componentId.includes(input.componentName)) continue;

        if (skipping && cursorParts) {
          const [cOrg, cFlow, cVx] = cursorParts;
          const rowKey = `${fr.organizationId}|${fr.flowId}|${d.vertexId}`;
          const cursorKey = `${cOrg}|${cFlow}|${cVx}`;
          if (rowKey.localeCompare(cursorKey) <= 0) continue;
          skipping = false;
        }

        if (items.length === input.limit) {
          hasMore = true;
          break outer;
        }

        items.push({
          organizationId: fr.organizationId,
          organizationName: fr.organizationName,
          externalOrgId: fr.externalOrgId,
          flowId: fr.flowId,
          flowName: fr.flowName,
          vertexId: d.vertexId,
          componentName: d.componentId,
          currentVersion: d.stampedVersion,
          latestVersion: d.liveVersion,
          versionsBehind,
        });
      }
    }

    const nextCursor =
      hasMore && items.length > 0
        ? `${items[items.length - 1].organizationId}|${items[items.length - 1].flowId}|${items[items.length - 1].vertexId}`
        : null;

    return { items, nextCursor };
  }
}
