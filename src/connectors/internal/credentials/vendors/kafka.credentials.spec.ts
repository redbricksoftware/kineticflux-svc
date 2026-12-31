import type { ConnectorInstance } from '@kineticflux/shared-dto';
import { CATALOG_CREDENTIAL_SCHEMAS } from '../../../../catalog/catalog.js';
const kafkaCredentialSchema = CATALOG_CREDENTIAL_SCHEMAS.get('kafka')!;
import type { RenewingMaterialiseContext } from '../context.js';
import { kafkaEntries } from './kafka.credentials.js';

const resolved = async (ssl: unknown): Promise<unknown> => {
  const { creds } = await kafkaEntries[0].materialise({
    connectorInstanceId: 'ci-kafka',
    instance: { metadata: { brokers: 'broker.invalid:9093', saslMechanism: 'PLAIN', username: 'user', ...(ssl === undefined ? {} : { ssl }) } } as unknown as ConnectorInstance,
    parsed: { password: 'secret' },
    deps: { connectorRegistry: { tryGetSchema: () => kafkaCredentialSchema } },
  } as unknown as RenewingMaterialiseContext);
  return (creds as { ssl: unknown }).ssl;
};

describe('Kafka runs with the TLS setting that was tested (svc-031-04)', () => {
  it('sends the password without TLS only when that was chosen', async () => {
    for (const on of [undefined, null, '', 'true', true]) expect(await resolved(on)).toBe(true);
    for (const off of ['false', false]) expect(await resolved(off)).toBe(false);
  });
});
