import { NotFoundException } from '@nestjs/common';
import { Connector } from '@kineticflux/shared-dto';
import { ConnectorAuthTypeENUM, ConnectorCategoryENUM, ConnectorStatusENUM } from '@kineticflux/shared-dto';
import { ConnectorCatalogController } from './connectorCatalog.controller';
import { ConnectorCatalogService } from '../services/connectorCatalog.service';

function buildConnector(): Connector {
  return {
    connectorId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    vendor: 'adp',
    displayName: 'ADP Workforce Now',
    category: ConnectorCategoryENUM.HR_PAYROLL,
    icon: 'adp-logo',
    authType: ConnectorAuthTypeENUM.MTLS_OAUTH2,
    docsUrl: 'https://developers.adp.com/',
    status: ConnectorStatusENUM.GA,
    deprecationNote: null,
    standardFields: {} as any,
  } as Connector;
}

function build() {
  const catalogService = {
    list: jest.fn().mockResolvedValue([buildConnector()]),
    findOne: jest.fn().mockResolvedValue(buildConnector()),
  } as unknown as ConnectorCatalogService;

  const ctrl = new ConnectorCatalogController(catalogService);
  return { ctrl, catalogService };
}

describe('ConnectorCatalogController', () => {
  describe('list', () => {
    it('calls service.list with includeDeprecated=false by default', async () => {
      const { ctrl, catalogService } = build();
      await ctrl.list();
      expect(catalogService.list).toHaveBeenCalledWith(false);
    });

    it('passes includeDeprecated=true when query param is "true"', async () => {
      const { ctrl, catalogService } = build();
      await ctrl.list('true');
      expect(catalogService.list).toHaveBeenCalledWith(true);
    });

    it('returns the connector array from the service', async () => {
      const { ctrl } = build();
      const result = await ctrl.list();
      expect(result).toHaveLength(1);
      expect((result as Connector[])[0].vendor).toBe('adp');
    });
  });

  describe('findOne', () => {
    it('calls service.findOne with the given connectorId', async () => {
      const { ctrl, catalogService } = build();
      const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
      await ctrl.findOne(id);
      expect(catalogService.findOne).toHaveBeenCalledWith(id);
    });

    it('propagates NotFoundException from service', async () => {
      const { ctrl, catalogService } = build();
      (catalogService.findOne as jest.Mock).mockRejectedValue(new NotFoundException());
      await expect(ctrl.findOne('unknown')).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
