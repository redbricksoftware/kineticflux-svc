import { NotFoundException } from '@nestjs/common';
import type { Repository, SelectQueryBuilder } from 'typeorm';
import { Connector } from '@kineticflux/shared-dto';
import { ConnectorAuthTypeENUM, ConnectorCategoryENUM, ConnectorStatusENUM } from '@kineticflux/shared-dto';
import type { StandardFields } from '@kineticflux/shared-dto/shared/models/standardField.entity';
import { ConnectorCatalogService } from './connectorCatalog.service.js';
import { ConnectorRegistryService } from './connectorRegistry.service.js';
import { CredentialSsrfGuardService } from './credentialSsrfGuard.service.js';

const CONNECTOR_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const CONNECTOR_ID_2 = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

function buildConnector(overrides: Partial<Connector> = {}): Connector {
  return {
    connectorId: CONNECTOR_ID,
    vendor: 'adp',
    displayName: 'ADP',
    category: ConnectorCategoryENUM.HRIS,
    icon: 'adp-logo',
    authType: ConnectorAuthTypeENUM.MTLS_OAUTH2,
    allowedAuthTypes: [ConnectorAuthTypeENUM.MTLS_OAUTH2],
    docsUrl: 'https://developers.adp.com/',
    status: ConnectorStatusENUM.GA,
    deprecationNote: null,
    standardFields: {} as unknown as StandardFields,
    ...overrides,
  };
}

type ConnectorQueryBuilder = Pick<SelectQueryBuilder<Connector>, 'where' | 'andWhere' | 'orderBy' | 'getMany' | 'getOne'>;
type ConnectorReadRepo = Pick<Repository<Connector>, 'findOne' | 'find' | 'createQueryBuilder'>;

function makeQueryBuilder(results: Connector[]): ConnectorQueryBuilder {
  return {
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    getMany: jest.fn().mockResolvedValue(results),
    getOne: jest.fn().mockResolvedValue(results[0] ?? null),
  };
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
  } as unknown as ConnectorReadRepo & { findOne: jest.Mock; find: jest.Mock; createQueryBuilder: jest.Mock };

  // Real registry so "registered vendor -> true, unregistered -> false" tests
  // exercise the genuine registration set instead of a stub that could drift
  // from it. The injected SSRF guard is only reached from validateAndRun, which
  // the catalog service never calls.
  const registry = new ConnectorRegistryService(new CredentialSsrfGuardService(), {} as never);
  const svc = new ConnectorCatalogService(readRepo as unknown as Repository<Connector>, registry);
  return { svc, readRepo, qb, registry };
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

  // WEB-QUAL-004: supportsInCanvasCreate is derived at read time from the
  // real ConnectorRegistryService registration set, not a persisted column.
  describe('supportsInCanvasCreate (WEB-QUAL-004)', () => {
    it('populates true for a vendor registered in ConnectorRegistryService', async () => {
      const { svc, registry } = build([buildConnector({ vendor: 'adp' })]);
      expect(registry.tryGetSchema('adp')).not.toBeNull(); // sanity: genuinely registered
      const [result] = await svc.list();
      expect(result.supportsInCanvasCreate).toBe(true);
    });

    it('populates false for a vendor NOT registered in ConnectorRegistryService', async () => {
      const unregistered = buildConnector({ vendor: 'not-a-real-vendor' });
      const { svc, registry } = build([unregistered]);
      expect(registry.tryGetSchema('not-a-real-vendor')).toBeNull(); // sanity: genuinely unregistered
      const [result] = await svc.list();
      expect(result.supportsInCanvasCreate).toBe(false);
    });

    it('is also populated on the findOne() single-row path', async () => {
      const { svc } = build([buildConnector({ vendor: 'adp' })]);
      const result = await svc.findOne(CONNECTOR_ID);
      expect(result.supportsInCanvasCreate).toBe(true);
    });
  });
});
