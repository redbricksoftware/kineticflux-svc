import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { RunErrorDTO } from '../dto/runError.dto';
import { RunVertexOutputDTO } from '../dto/runVertexOutput.dto';

interface RunResult {
  outputs?: Record<string, unknown>;
}

@Injectable()
export class RunInspectorService {
  constructor(
    @InjectRepository(FlowRun, 'read')
    private readonly runsRead: Repository<FlowRun>,
  ) {}

  async getVertexOutput(
    organizationId: string,
    flowRunId: string,
    vertexId: string,
  ): Promise<RunVertexOutputDTO> {
    const row = await this.runsRead.findOne({
      where: { flowRunId, organizationId },
    });
    if (!row) throw new NotFoundException(`FlowRun not found: ${flowRunId}`);
    const outputs = (row.result as RunResult | null)?.outputs;
    const output = outputs && Object.prototype.hasOwnProperty.call(outputs, vertexId)
      ? outputs[vertexId]
      : null;
    return { output: output ?? null };
  }

  async getError(
    organizationId: string,
    flowRunId: string,
  ): Promise<RunErrorDTO> {
    const row = await this.runsRead.findOne({
      where: { flowRunId, organizationId },
    });
    if (!row) throw new NotFoundException(`FlowRun not found: ${flowRunId}`);
    return { error: row.error ?? null };
  }
}
