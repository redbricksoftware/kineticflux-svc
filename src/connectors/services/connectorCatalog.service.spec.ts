import { NotFoundException } from '@nestjs/common';
import { Connector } from '@kineticflux/shared-dto';
import { ConnectorAuthTypeENUM, ConnectorCategoryENUM, ConnectorStatusENUM } from '@kineticflux/shared-dto';
import { ConnectorCatalogService } from './connectorCatalog.service.js';

const CONNECTOR_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const CONNECTOR_ID_2 = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

function buildConnector(overrides: Partial<Connector> = {}): Connector {
  return {
    connectorId: CONNECTOR_ID,
    vendor: 'adp',
    displayName: 'ADP',
    category: ConnectorCategoryENUM.HR_PAYROLL,
    icon: 'adp-logo',
    authType: ConnectorAuthTypeENUM.MTLS_OAUTH2,
    docsUrl: 'https://developers.adp.com/',
    status: ConnectorStatusENUM.GA,
    deprecationNote: null,
    standardFields: {} as any,
    ...overrides,
  };
}

function makeQueryBuilder(results: Connector[]) {
  const qb: any = {
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    getMany: jest.fn().mockResolvedValue(results),
    getOne: jest.fn().mockResolvedValue(results[0] ?? null),
  };
  return qb;
}

function build(rows: Connector[] = [buildConnector()]) {
  const qb = makeQueryBuilder(rows.filter((r) => r.status !== ConnectorStatusENUM.DEPRECATED));

  const readRepo = {
    findOne: jest.fn().mockImplementation(({ where }: { where: Record<string, unknown> }) => {
      const match = rows.find((r) => {
        if (where.connectorId) return r.connectorId === where.connectorId;
        return false;
      });
      return Promise.resolve(match ?? null);
    }),
    find: jest.fn().mockResolvedValue(rows),
    createQueryBuilder: jest.fn().mockReturnValue(qb),
  } as any;

  const svc = new ConnectorCatalogService(readRepo);
  return { svc, readRepo, qb };
}

describe('ConnectorCatalogService', () => {
  describe('list', () => {
    it('returns non-deprecated connectors by default', async () => {
      const deprecated = buildConnector({ connectorId: CONNECTOR_ID_2, vendor: 'old', status: ConnectorStatusENUM.DEPRECATED });
      const { svc } = build([buildConnector(), deprecated]);
      const result = await svc.list();
      expect(result).toHaveLength(1);
      expect(result[0].vendor).toBe('adp');
    });

    it('returns all connectors when includeDeprecated=true', async () => {
      const deprecated = buildConnector({ connectorId: CONNECTOR_ID_2, vendor: 'old', status: ConnectorStatusENUM.DEPRECATED });
      const { svc, readRepo } = build([buildConnector(), deprecated]);
      const result = await svc.list(true);
      expect(readRepo.find).toHaveBeenCalledWith({ order: { displayName: 'ASC' } });
      expect(result).toHaveLength(2);
    });
  });

  describe('findOne', () => {
    it('returns the connector for a valid id', async () => {
      const { svc } = build();
      const result = await svc.findOne(CONNECTOR_ID);
      expect(result.connectorId).toBe(CONNECTOR_ID);
    });

    it('throws NotFoundException for an unknown id', async () => {
      const { svc } = build([]);
      await expect(svc.findOne('unknown-id')).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
