import { type InputDefinitionDTO, InputTypeENUM } from '@kineticflux/shared-dto';
import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';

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
  // The editor does not store a choice that was left at its default.
  const chosen = (name: string) => data[name] ?? (inputs?.find((i) => i.name === name) as { value?: unknown } | undefined)?.value;
  const names = inputs ? inputs.filter((i) => i.type === InputTypeENUM.CONNECTOR_INSTANCE && Object.entries(i.activeWhen ?? {}).every(([k, v]) => chosen(k) === v)).map((i) => i.name) : USUAL_NAMES;
  return names.flatMap((inputName) => {
    const value = data[inputName];
    return typeof value === 'string' && UUID_RE.test(value) ? [{ inputName, connectorInstanceId: value.toLowerCase() }] : [];
  });
}
