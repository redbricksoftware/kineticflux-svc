import { InputTypeENUM } from '@kineticflux/shared-dto';
import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';
import { connectorInputsOf } from './connectorInputs.js';

const A = '11111111-1111-1111-1111-111111111111';
const B = '22222222-2222-2222-2222-222222222222';
const connectorInputs = ALL_MANIFESTS.flatMap(({ componentId, inputs }) => inputs.filter((i) => i.type === InputTypeENUM.CONNECTOR_INSTANCE).map((input) => ({ componentId, input })));

describe('connectorInputsOf (svc-049-01)', () => {
  it('finds the connection in every connector input of every component', () => {
    expect(new Set(connectorInputs.map(({ input }) => input.name)).size).toBeGreaterThan(20);
    for (const { componentId, input } of connectorInputs) {
      expect(connectorInputsOf({ componentId, ...input.activeWhen, [input.name]: A })).toEqual([{ inputName: input.name, connectorInstanceId: A }]);
    }
  });

  it('finds both connections of a step that uses two', () => {
    const data = { componentId: 'core.rag', embeddingProvider: 'openai', vectorProvider: 'pgvector', embeddingOpenaiCredential: A, vectorStorePostgresConnection: B };
    expect(connectorInputsOf(data).map((c) => c.connectorInstanceId)).toEqual([A, B]);
  });

  it('leaves out the connection of a provider that the step does not use, and takes the default provider when none is stored', () => {
    const connections = { componentId: 'core.database-query', postgresConnection: A, mysqlConnection: B };
    expect(connectorInputsOf({ ...connections, provider: 'mysql' })).toEqual([{ inputName: 'mysqlConnection', connectorInstanceId: B }]);
    expect(connectorInputsOf(connections)).toEqual([{ inputName: 'postgresConnection', connectorInstanceId: A }]);
  });

  it('goes by the usual names for a component that is not known (any more)', () => {
    expect(connectorInputsOf({ componentId: 'gone', connectorInstanceId: A, connectionInstanceId: B, text: A })).toHaveLength(2);
    expect(connectorInputsOf({ componentId: 'gone', connectorInstanceId: 'not-a-uuid' })).toEqual([]);
  });
});
