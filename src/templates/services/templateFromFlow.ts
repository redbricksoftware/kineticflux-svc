import { isDeepStrictEqual } from 'node:util';
import type { BlankedFieldDTO, ComponentManifestDTO, FlowNode, Template } from '@kineticflux/shared-dto';
import { fieldsHiddenFromReaders } from '../../flows/services/flowSecretsForReaders.js';
import { applyBlanking } from './templateBlanking.js';

/** A template as it was saved, and the fields of the flow that are not in it as they were. */
export type SavedTemplate = Template & { blankedFields: BlankedFieldDTO[] };

/**
 * The steps of a flow as a template holds them, and what was left out.
 *
 * Whoever may not edit the flow is shown marks in place of some of its values. Those values stay out
 * of the template whatever the request says: it is made from the stored flow, and would carry them to
 * everybody whom the template reaches (svc-948-01).
 */
export function stepsForTemplate(nodes: FlowNode[], asked: BlankedFieldDTO[], manifestById: ReadonlyMap<string, ComponentManifestDTO>, mayEditFlow: boolean): { nodes: FlowNode[]; blankedFields: BlankedFieldDTO[] } {
  const kept = applyBlanking(nodes, mayEditFlow ? asked : [...asked, ...fieldsHiddenFromReaders(nodes, [...manifestById.values()])], manifestById);
  const blankedFields = nodes.flatMap(({ id, data }, i) =>
    Object.entries(data ?? {})
      .filter(([name, value]) => !isDeepStrictEqual((kept[i]?.data as Record<string, unknown> | undefined)?.[name], value))
      .map(([fieldName]) => ({ nodeId: id, fieldName })),
  );
  return { nodes: kept, blankedFields };
}
