import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { Flow } from '@kineticflux/shared-dto';
import type { TopFlowItemDTO, TopFlowsResponseDTO } from '@kineticflux/shared-dto/cost/topFlows.dto';

/** token-svc ranks the flows over all their runs; only the names are missing. */
export type TokenSvcTopFlowsResponse = Omit<TopFlowsResponseDTO, 'items'> & { items: Array<Omit<TopFlowItemDTO, 'flowName'>> };

@Injectable()
export class TopFlowsEnrichmentService {
  constructor(@InjectRepository(Flow, 'read') private readonly flowRepo: Repository<Flow>) {}

  /** A deleted flow keeps its row, with the name null: its spend counts. */
  async enrich(orgId: string, response: TokenSvcTopFlowsResponse): Promise<TopFlowsResponseDTO> {
    if (response.items.length === 0) return { ...response, items: [] };
    const flows = await this.flowRepo.findBy({ flowId: In(response.items.map((i) => i.flowId)), organizationId: orgId });
    const nameByFlowId = new Map(flows.map((f) => [f.flowId, f.name]));
    return { ...response, items: response.items.map((i) => ({ ...i, flowName: nameByFlowId.get(i.flowId) ?? null })) };
  }
}
