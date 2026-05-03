import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Flow } from '@integrationbuilder/shared-dto';
import {
  Executor,
  Graph,
  defaultRegistry,
  mapFlowDataToEngineGraph,
  type VertexRunResult,
} from '@integrationbuilder/runner';
import { Repository } from 'typeorm';

@Injectable()
export class VertexRunService {
  constructor(
    @InjectRepository(Flow, 'read')
    private readonly flowReadRepo: Repository<Flow>,
  ) {}

  async runVertex(
    organizationId: string,
    flowId: string,
    vertexId: string,
    inputs: object,
    actorUserId?: string,
  ): Promise<VertexRunResult> {
    const flow = await this.flowReadRepo.findOne({
      where: { flowId, organizationId },
    });
    if (!flow) throw new NotFoundException(`Flow not found: ${flowId}`);

    const graph = new Graph(
      mapFlowDataToEngineGraph(flow.data),
      defaultRegistry,
    );
    return Executor.runVertex(graph, vertexId, inputs, {
      organizationId,
      actorUserId,
    });
  }
}
