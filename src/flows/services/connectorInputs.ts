import { type InputDefinitionDTO, InputTypeENUM } from '@kineticflux/shared-dto';
import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';
import { activeWhenMatches, withDefaults } from './inputAvailability.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** For a component that this svc does not know (any more): the names that connector inputs usually have. */
const USUAL_NAMES = ['connectorInstanceId', 'connectionInstanceId'];

const inputsByComponent = new Map<string, readonly InputDefinitionDTO[]>(ALL_MANIFESTS.map((m) => [m.componentId, m.inputs]));

/**
 * The connector instances that a step uses, by input. Each connector input of the
 * manifest counts, whatever its name, unless its `activeWhen` says that the step does
 * not read it: a connection left behind by a former choice of provider is not in use.
 */
export function connectorInputsOf(data: Record<string, unknown>): { inputName: string; connectorInstanceId: string }[] {
  const inputs = typeof data.componentId === 'string' ? inputsByComponent.get(data.componentId) : undefined;
  const chosen = withDefaults(inputs ?? [], data);
  const names = inputs ? inputs.filter((i) => i.type === InputTypeENUM.CONNECTOR_INSTANCE && activeWhenMatches(i.activeWhen, chosen)).map((i) => i.name) : USUAL_NAMES;
  return names.flatMap((inputName) => {
    const value = data[inputName];
    return typeof value === 'string' && UUID_RE.test(value) ? [{ inputName, connectorInstanceId: value.toLowerCase() }] : [];
  });
}
