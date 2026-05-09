import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Connector } from '@kineticflux/shared-dto';
import { FindOptionsWhere, Repository } from 'typeorm';
import { ConnectorStatusENUM } from '@kineticflux/shared-dto';

@Injectable()
export class ConnectorCatalogService {
  constructor(
    @InjectRepository(Connector, 'read')
    private readonly connectorRead: Repository<Connector>,
    @InjectRepository(Connector)
    private readonly connectorWrite: Repository<Connector>,
  ) {}

  async list(includeDeprecated = false): Promise<Connector[]> {
    const where: FindOptionsWhere<Connector> = {};
    // When not including deprecated, filter them out via a query
    if (!includeDeprecated) {
      return this.connectorRead
        .createQueryBuilder('c')
        .where('c.status != :status', { status: ConnectorStatusENUM.DEPRECATED })
        .orderBy('c.displayName', 'ASC')
        .getMany();
    }
    return this.connectorRead.find({ order: { displayName: 'ASC' } });
  }

  async findOne(connectorId: string): Promise<Connector> {
    const row = await this.connectorRead.findOne({ where: { connectorId } });
    if (!row) throw new NotFoundException(`Connector ${connectorId} not found`);
    return row;
  }

  async findByVendor(vendor: string): Promise<Connector | null> {
    return this.connectorRead.findOne({ where: { vendor } });
  }

  /** Admin-only: upsert by vendor slug. Returns the saved row. */
  async upsertByVendor(data: Omit<Connector, 'connectorId' | 'standardFields'>): Promise<Connector> {
    const existing = await this.connectorWrite.findOne({ where: { vendor: data.vendor } });
    if (existing) {
      Object.assign(existing, data);
      return this.connectorWrite.save(existing);
    }
    return this.connectorWrite.save(this.connectorWrite.create(data));
  }
}
