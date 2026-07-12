import { Connector } from '@kineticflux/shared-dto';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import { QueryFailedError } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity.js';
import type { InsertResult, Repository, UpsertOptions } from 'typeorm';
import { ConnectorSeedService } from './connectorSeed.service.js';

type UpsertArgs = [QueryDeepPartialEntity<Connector> | QueryDeepPartialEntity<Connector>[], string[] | UpsertOptions<Connector>];
type UpsertMock = jest.Mock<Promise<InsertResult>, UpsertArgs>;

interface ConnectorRepoMock {
  upsert: UpsertMock;
}

const EMPTY_INSERT_RESULT = { identifiers: [], generatedMaps: [], raw: [] } as unknown as InsertResult;

function build(upsertImpl?: UpsertMock) {
  const upsert: UpsertMock = upsertImpl ?? (jest.fn() as UpsertMock).mockResolvedValue(EMPTY_INSERT_RESULT);

  const connectorWrite: ConnectorRepoMock = { upsert };
  const svc = new ConnectorSeedService(connectorWrite as unknown as Repository<Connector>);
  return { svc, connectorWrite, upsert };
}

/** Extract the rows + options the service passed to repo.upsert. */
function lastUpsertCall(upsert: ConnectorRepoMock['upsert']): { rows: Array<QueryDeepPartialEntity<Connector>>; options: UpsertOptions<Connector> } {
  const [rowsArg, optionsArg] = upsert.mock.calls[upsert.mock.calls.length - 1];
  const rows = Array.isArray(rowsArg) ? rowsArg : [rowsArg];
  return { rows, options: optionsArg as UpsertOptions<Connector> };
}

describe('ConnectorSeedService', () => {
  describe('seedCatalog', () => {
    it('upserts ALL known vendors in a single bulk call (no N+1)', async () => {
      const { svc, upsert } = build();
      await svc.seedCatalog();

      // Exactly one round-trip — the whole catalog is one upsert, not a loop.
      expect(upsert).toHaveBeenCalledTimes(1);

      const { rows } = lastUpsertCall(upsert);
      expect(rows).toHaveLength(ConnectorSeedService.knownVendors.length);
      const vendors = rows.map((r) => (r as { vendor: string }).vendor);
      expect(vendors).toEqual(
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
    });

    it('conflicts on vendor and skips the write when no values changed (idempotent no-op)', async () => {
      const { svc, upsert } = build();
      await svc.seedCatalog();

      const { options } = lastUpsertCall(upsert);
      expect(options.conflictPaths).toEqual(['vendor']);
      // skipUpdateIfNoValuesChanged is what makes a second, unchanged boot a true
      // no-op at the DB layer (ON CONFLICT ... WHERE col IS DISTINCT FROM EXCLUDED).
      expect(options.skipUpdateIfNoValuesChanged).toBe(true);
    });

    it('is idempotent: a second boot issues the SAME upsert (no extra per-vendor writes)', async () => {
      const { svc, upsert } = build();
      await svc.seedCatalog();
      const firstCallCount = upsert.mock.calls.length;
      const { rows: firstRows } = lastUpsertCall(upsert);

      await svc.seedCatalog();

      // The second boot does not fan out into per-vendor writes — it is still a
      // single bulk upsert, identical in shape to the first. With
      // skipUpdateIfNoValuesChanged the DB performs zero row writes when nothing
      // changed.
      expect(upsert.mock.calls.length).toBe(firstCallCount + 1);
      const { rows: secondRows } = lastUpsertCall(upsert);
      expect(secondRows).toHaveLength(firstRows.length);
    });

    it('seeds slack with BOT_TOKEN authType', async () => {
      const { svc, upsert } = build();
      await svc.seedCatalog();
      const { rows } = lastUpsertCall(upsert);
      const slackRow = rows.find((r) => (r as { vendor: string }).vendor === 'slack') as { authType: ConnectorAuthTypeENUM } | undefined;
      expect(slackRow).toBeDefined();
      expect(slackRow?.authType).toBe(ConnectorAuthTypeENUM.BOT_TOKEN);
    });

    it('seeds stripe with API_KEY authType', async () => {
      const { svc, upsert } = build();
      await svc.seedCatalog();
      const { rows } = lastUpsertCall(upsert);
      const stripeRow = rows.find((r) => (r as { vendor: string }).vendor === 'stripe') as { authType: ConnectorAuthTypeENUM } | undefined;
      expect(stripeRow).toBeDefined();
      expect(stripeRow?.authType).toBe(ConnectorAuthTypeENUM.API_KEY);
    });

    it.each([
      ['hubspot', ConnectorAuthTypeENUM.API_KEY],
      ['pipedrive', ConnectorAuthTypeENUM.API_KEY],
      ['calendly', ConnectorAuthTypeENUM.API_KEY],
      ['azure-blob', ConnectorAuthTypeENUM.AZURE_BLOB_KEY],
      ['salesforce', ConnectorAuthTypeENUM.SALESFORCE_CLIENT_CREDENTIALS],
    ])('seeds %s with the expected authType', async (vendor, authType) => {
      const { svc, upsert } = build();
      await svc.seedCatalog();
      const { rows } = lastUpsertCall(upsert);
      const row = rows.find((r) => (r as { vendor: string }).vendor === vendor) as { authType: ConnectorAuthTypeENUM } | undefined;
      expect(row).toBeDefined();
      expect(row?.authType).toBe(authType);
    });

    it.each(['sftp', 's3', 'slack', 'stripe'])('includes %s in the known-vendor list', (vendor) => {
      expect(ConnectorSeedService.knownVendors).toContain(vendor);
    });

    it('rethrows a Postgres invalid-enum-value error as an actionable ALTER TYPE message', async () => {
      const enumMessage = 'invalid input value for enum connectors_authtype_enum: "ADROLL_OAUTH2"';
      const driverError = Object.assign(new Error(enumMessage), { code: '22P02' });
      const qfe = new QueryFailedError('INSERT ... ON CONFLICT', [], driverError);

      const { svc } = build((jest.fn() as UpsertMock).mockRejectedValue(qfe));

      await expect(svc.seedCatalog()).rejects.toThrow(/connectors_authtype_enum/);
      await expect(svc.seedCatalog()).rejects.toThrow(/ADROLL_OAUTH2/);
      await expect(svc.seedCatalog()).rejects.toThrow(/ALTER TYPE .* ADD VALUE/);
    });

    it('propagates a non-enum QueryFailedError unchanged', async () => {
      const driverError = Object.assign(new Error('deadlock detected'), { code: '40P01' });
      const qfe = new QueryFailedError('INSERT ...', [], driverError);

      const { svc } = build((jest.fn() as UpsertMock).mockRejectedValue(qfe));

      await expect(svc.seedCatalog()).rejects.toThrow(/deadlock detected/);
    });
  });

  describe('onApplicationBootstrap', () => {
    it('delegates to seedCatalog', async () => {
      const { svc } = build();
      const spy = jest.spyOn(svc, 'seedCatalog').mockResolvedValue(undefined);
      await svc.onApplicationBootstrap();
      expect(spy).toHaveBeenCalledTimes(1);
    });
  });
});
