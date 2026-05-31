import { Connector } from '@kineticflux/shared-dto';
import { ConnectorAuthTypeENUM, ConnectorCategoryENUM, ConnectorStatusENUM } from '@kineticflux/shared-dto';
import type { StandardFields } from '@kineticflux/shared-dto/shared/models/standardField.entity';
import type { Repository } from 'typeorm';
import { ConnectorSeedService } from './connectorSeed.service.js';

function buildConnectorRow(vendor: string): Connector {
  return {
    connectorId: `${vendor}-id`,
    vendor,
    displayName: vendor,
    category: ConnectorCategoryENUM.OTHER,
    icon: null,
    authType: ConnectorAuthTypeENUM.NONE,
    allowedAuthTypes: [ConnectorAuthTypeENUM.NONE],
    status: ConnectorStatusENUM.GA,
    docsUrl: null,
    deprecationNote: null,
    // Relation field never read in these unit tests — minimal boundary stub.
    standardFields: {} as unknown as StandardFields,
  };
}

interface ConnectorRepoMock {
  findOne: jest.Mock<Promise<Connector | null>, [{ where: { vendor: string } }]>;
  create: jest.Mock<Connector, [Partial<Connector>]>;
  save: jest.Mock<Promise<Connector>, [Connector]>;
}

function build(existingVendors: string[] = []) {
  const saved: string[] = [];
  const createdRows: Connector[] = [];

  const connectorWrite: ConnectorRepoMock = {
    findOne: jest.fn(({ where }: { where: { vendor: string } }) => {
      const found = existingVendors.includes(where.vendor);
      return Promise.resolve(found ? buildConnectorRow(where.vendor) : null);
    }),
    create: jest.fn((data: Partial<Connector>) => {
      const row = { ...buildConnectorRow(data.vendor ?? ''), ...data };
      createdRows.push(row);
      return row;
    }),
    save: jest.fn((row: Connector) => {
      saved.push(row.vendor);
      return Promise.resolve(row);
    }),
  };

  const svc = new ConnectorSeedService(connectorWrite as unknown as Repository<Connector>);
  return { svc, connectorWrite, saved, createdRows };
}

describe('ConnectorSeedService', () => {
  describe('seedCatalog', () => {
    it('seeds all known vendors on first run', async () => {
      const { svc, saved } = build([]);
      await svc.seedCatalog();
      // Phase 4 added sendgrid + smtp (standalone-component credential migration);
      // Phase 5 added postgres + mysql + mssql. Zendesk rework (Phase 8) added `zendesk`.
      expect(saved).toEqual(
        expect.arrayContaining([
          'adp',
          'system',
          'anthropic',
          'openai',
          'ollama',
          'cohere',
          'deepgram',
          'elevenlabs',
          'twilio',
          'aws-sns',
          'discord',
          'sendgrid',
          'smtp',
          'postgres',
          'mysql',
          'mssql',
          'sftp',
          's3',
          'google',
          'slack',
          'stripe',
          'hubspot',
          'pipedrive',
          'calendly',
          'azure-blob',
          'salesforce',
          'zendesk',
          'generic_http',
        ]),
      );
      expect(saved).toHaveLength(ConnectorSeedService.knownVendors.length);
    });

    it('is idempotent: calling twice creates each vendor only once', async () => {
      const { svc, connectorWrite, saved } = build([]);
      await svc.seedCatalog();
      const firstRunSaved = [...saved];

      // Second call: now all vendors "exist"
      connectorWrite.findOne.mockImplementation(({ where }: { where: { vendor: string } }) => {
        return Promise.resolve(firstRunSaved.includes(where.vendor) ? buildConnectorRow(where.vendor) : null);
      });

      await svc.seedCatalog();
      // No additional saves
      expect(saved).toHaveLength(firstRunSaved.length);
    });

    it('skips vendors that already exist', async () => {
      const { svc, saved } = build(['adp', 'system']);
      await svc.seedCatalog();
      // Phase 7 added `google`; standalone-component credential migration added `openai` + `ollama` (Phase 1), `cohere` + `deepgram` + `elevenlabs` (Phase 2), `twilio` + `aws-sns` + `discord` (Phase 3), `sendgrid` + `smtp` (Phase 4), and `postgres` + `mysql` + `mssql` (Phase 5). Zendesk rework added `zendesk` (Phase 8).
      expect(saved).toEqual(
        expect.arrayContaining([
          'anthropic',
          'openai',
          'ollama',
          'cohere',
          'deepgram',
          'elevenlabs',
          'twilio',
          'aws-sns',
          'discord',
          'sendgrid',
          'smtp',
          'postgres',
          'mysql',
          'mssql',
          'sftp',
          's3',
          'google',
          'slack',
          'stripe',
          'hubspot',
          'pipedrive',
          'calendly',
          'azure-blob',
          'salesforce',
          'zendesk',
          'generic_http',
        ]),
      );
      expect(saved).toHaveLength(ConnectorSeedService.knownVendors.length - 2);
    });

    it('seeds adp, system, anthropic, sftp, s3, and slack vendors', async () => {
      const { svc } = build([]);
      await svc.seedCatalog();
      expect(ConnectorSeedService.knownVendors).toEqual(expect.arrayContaining(['adp', 'system', 'anthropic', 'sftp', 's3', 'slack']));
    });

    it('includes sftp in the catalog seed', () => {
      expect(ConnectorSeedService.knownVendors).toContain('sftp');
    });

    it('includes s3 in the catalog seed', () => {
      expect(ConnectorSeedService.knownVendors).toContain('s3');
    });

    it('includes slack in the catalog seed', () => {
      expect(ConnectorSeedService.knownVendors).toContain('slack');
    });

    it('slack catalog row carries BOT_TOKEN authType', async () => {
      const { svc, createdRows } = build([]);
      await svc.seedCatalog();
      const slackRow = createdRows.find((r) => r.vendor === 'slack');
      expect(slackRow).toBeDefined();
      expect(slackRow?.authType).toBe(ConnectorAuthTypeENUM.BOT_TOKEN);
    });

    it('includes stripe in the catalog seed', () => {
      expect(ConnectorSeedService.knownVendors).toContain('stripe');
    });

    it('stripe catalog row carries API_KEY authType', async () => {
      const { svc, createdRows } = build([]);
      await svc.seedCatalog();
      const stripeRow = createdRows.find((r) => r.vendor === 'stripe');
      expect(stripeRow).toBeDefined();
      expect(stripeRow?.authType).toBe(ConnectorAuthTypeENUM.API_KEY);
    });

    it('includes hubspot in the catalog seed with API_KEY authType', async () => {
      const { svc, createdRows } = build([]);
      await svc.seedCatalog();
      expect(ConnectorSeedService.knownVendors).toContain('hubspot');
      const hubspotRow = createdRows.find((r) => r.vendor === 'hubspot');
      expect(hubspotRow).toBeDefined();
      expect(hubspotRow?.authType).toBe(ConnectorAuthTypeENUM.API_KEY);
    });

    it('includes pipedrive in the catalog seed with API_KEY authType', async () => {
      const { svc, createdRows } = build([]);
      await svc.seedCatalog();
      expect(ConnectorSeedService.knownVendors).toContain('pipedrive');
      const pipedriveRow = createdRows.find((r) => r.vendor === 'pipedrive');
      expect(pipedriveRow).toBeDefined();
      expect(pipedriveRow?.authType).toBe(ConnectorAuthTypeENUM.API_KEY);
    });

    it('includes calendly in the catalog seed with API_KEY authType', async () => {
      const { svc, createdRows } = build([]);
      await svc.seedCatalog();
      expect(ConnectorSeedService.knownVendors).toContain('calendly');
      const calendlyRow = createdRows.find((r) => r.vendor === 'calendly');
      expect(calendlyRow).toBeDefined();
      expect(calendlyRow?.authType).toBe(ConnectorAuthTypeENUM.API_KEY);
    });

    it('includes azure-blob in the catalog seed with AZURE_BLOB_KEY authType', async () => {
      const { svc, createdRows } = build([]);
      await svc.seedCatalog();
      expect(ConnectorSeedService.knownVendors).toContain('azure-blob');
      const row = createdRows.find((r) => r.vendor === 'azure-blob');
      expect(row).toBeDefined();
      expect(row?.authType).toBe(ConnectorAuthTypeENUM.AZURE_BLOB_KEY);
    });

    it('includes salesforce in the catalog seed with SALESFORCE_USERPASS authType', async () => {
      const { svc, createdRows } = build([]);
      await svc.seedCatalog();
      expect(ConnectorSeedService.knownVendors).toContain('salesforce');
      const row = createdRows.find((r) => r.vendor === 'salesforce');
      expect(row).toBeDefined();
      expect(row?.authType).toBe(ConnectorAuthTypeENUM.SALESFORCE_USERPASS);
    });
  });

  describe('onApplicationBootstrap', () => {
    it('delegates to seedCatalog', async () => {
      const { svc } = build([]);
      const spy = jest.spyOn(svc, 'seedCatalog').mockResolvedValue(undefined);
      await svc.onApplicationBootstrap();
      expect(spy).toHaveBeenCalledTimes(1);
    });
  });
});
