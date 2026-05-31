import { NotFoundException } from '@nestjs/common';
import { Connector } from '@kineticflux/shared-dto';
import { ConnectorAuthTypeENUM, ConnectorCategoryENUM, ConnectorStatusENUM } from '@kineticflux/shared-dto';
import type { StandardFields } from '@kineticflux/shared-dto/shared/models/standardField.entity';
import { ConnectorCatalogController } from './connectorCatalog.controller.js';
import type { ConnectorCatalogService } from '../services/connectorCatalog.service.js';

function buildConnector(): Connector {
  return {
    connectorId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    vendor: 'adp',
    displayName: 'ADP',
    category: ConnectorCategoryENUM.HRIS,
    icon: 'adp-logo',
    authType: ConnectorAuthTypeENUM.MTLS_OAUTH2,
    allowedAuthTypes: [ConnectorAuthTypeENUM.MTLS_OAUTH2],
    docsUrl: 'https://developers.adp.com/',
    status: ConnectorStatusENUM.GA,
    deprecationNote: null,
    // Relation field never read in these unit tests — minimal boundary stub.
    standardFields: {} as unknown as StandardFields,
  };
}

interface CatalogServiceMock {
  list: jest.Mock;
  findOne: jest.Mock;
}

function build() {
  const catalogService: CatalogServiceMock = {
    list: jest.fn().mockResolvedValue([buildConnector()]),
    findOne: jest.fn().mockResolvedValue(buildConnector()),
  };

  const ctrl = new ConnectorCatalogController(catalogService as unknown as ConnectorCatalogService);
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
      expect(result[0].vendor).toBe('adp');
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
      catalogService.findOne.mockRejectedValue(new NotFoundException());
      await expect(ctrl.findOne('unknown')).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
