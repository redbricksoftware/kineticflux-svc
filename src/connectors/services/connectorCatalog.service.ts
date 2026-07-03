import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Connector } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { ConnectorStatusENUM } from '@kineticflux/shared-dto';
import { ConnectorRegistryService } from './connectorRegistry.service.js';

@Injectable()
export class ConnectorCatalogService {
  constructor(
    @InjectRepository(Connector, 'read')
    private readonly connectorRead: Repository<Connector>,
    private readonly connectorRegistry: ConnectorRegistryService,
  ) {}

  async list(includeDeprecated = false): Promise<Connector[]> {
    const rows = !includeDeprecated
      ? await this.connectorRead.createQueryBuilder('c').where('c.status != :status', { status: ConnectorStatusENUM.DEPRECATED }).orderBy('c.displayName', 'ASC').getMany()
      : await this.connectorRead.find({ order: { displayName: 'ASC' } });
    return rows.map((row) => this.withSupportsInCanvasCreate(row));
  }

  async findOne(connectorId: string): Promise<Connector> {
    const row = await this.connectorRead.findOne({ where: { connectorId } });
    if (!row) throw new NotFoundException(`Connector ${connectorId} not found`);
    return this.withSupportsInCanvasCreate(row);
  }

  /**
   * WEB-QUAL-004: supportsInCanvasCreate is NOT a persisted column on Connector
   * (see shared-dto's connector.entity.ts) — it's derived at read time from
   * ConnectorRegistryService's registration set, the same registry that backs
   * the in-canvas Create modal's credential schema + test-credentials adapter.
   * tryGetSchema returns the schema when the vendor is registered and null
   * otherwise, so `!== null` is exactly "can the in-canvas modal render and
   * submit for this vendor" — the honest boolean, not a guess. Every row gets
   * a real true/false; the registry never reports "unknown".
   */
  private withSupportsInCanvasCreate(row: Connector): Connector {
    row.supportsInCanvasCreate = this.connectorRegistry.tryGetSchema(row.vendor) !== null;
    return row;
  }
}
