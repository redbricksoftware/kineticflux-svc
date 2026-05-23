import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Connector } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { ConnectorStatusENUM } from '@kineticflux/shared-dto';

@Injectable()
export class ConnectorCatalogService {
  constructor(
    @InjectRepository(Connector, 'read')
    private readonly connectorRead: Repository<Connector>,
  ) {}

  async list(includeDeprecated = false): Promise<Connector[]> {
    if (!includeDeprecated) {
      return this.connectorRead.createQueryBuilder('c').where('c.status != :status', { status: ConnectorStatusENUM.DEPRECATED }).orderBy('c.displayName', 'ASC').getMany();
    }
    return this.connectorRead.find({ order: { displayName: 'ASC' } });
  }

  async findOne(connectorId: string): Promise<Connector> {
    const row = await this.connectorRead.findOne({ where: { connectorId } });
    if (!row) throw new NotFoundException(`Connector ${connectorId} not found`);
    return row;
  }
}
