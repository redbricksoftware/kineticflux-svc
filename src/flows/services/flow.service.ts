import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Flow } from '@integrationbuilder/shared-dto';
import { Repository } from 'typeorm';

@Injectable()
export class FlowService {
  constructor(
    @InjectRepository(Flow, 'read') private readonly flowReadRepo: Repository<Flow>,
    @InjectRepository(Flow) private readonly flowRepo: Repository<Flow>,
  ) {}

  async findOne(organizationId: string, flowId: string): Promise<Flow> {
    const flow = await this.flowReadRepo.findOne({ where: { flowId, organizationId } });
    if (!flow) throw new NotFoundException(`Flow ${flowId} not found`);
    return flow;
  }
}
