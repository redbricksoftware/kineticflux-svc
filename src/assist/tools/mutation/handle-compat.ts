import { InputTypeENUM } from '@kineticflux/shared-dto';
import { effectiveAcceptsForNonHandleInput, wireTypeSatisfies } from '../../../flows/services/handle-accepts.js';
import { dynamicOutputHandleNames, dynamicInputHandleNames } from './dynamic-handles.js';

export interface ManifestOutputForHandle {
  name: string;
  type?: string;
  handleType?: string;
}
export interface ManifestInputForHandle {
  name: string;
  type?: string;
  accepts?: string | string[];
  noHandle?: boolean;
}
export interface ManifestForHandleCheck {
  componentId: string;
  inputs: ManifestInputForHandle[];
  outputs: ManifestOutputForHandle[];
}

const notConnectable = (componentId: string | undefined, input: string, type: string | undefined): Error =>
  new Error(`input handle "${input}" on component "${componentId}" is not connectable by an edge — it is a "${type}" field configured directly (e.g. via its modal / set_field_value), not wired. Remove this edge and set the value with set_field_value.`);

/**
 * Validate that `sourceOutput` exists on the source component, `targetInput` on
 * the target, and the handle types are compatible. Throws a model-actionable
 * Error on a mismatch; no-ops when either manifest is missing (lenient, matching
 * the original add_edge behavior). Shared by add_edge and generate_flow.
 *
 * The effective-accepts computation MIRRORS `flowGraph.validator.ts`
 * (validateEdges) exactly — both use `effectiveAcceptsForNonHandleInput` — so a
 * wire the assist tools accept here can never be rejected by the final persist
 * validator (which would abort the build with HANDLE_TYPE_MISMATCH and no chance
 * for the model to self-correct). Non-wirable inputs (SECRET / noHandle, plus the
 * TABLE / TAB / DATA_MAPPER_CONFIG / JSON_SCHEMA / CONNECTOR_INSTANCE field types
 * whose effective accepts is empty) are rejected with a hint to use
 * set_field_value instead of an edge.
 */
export function validateHandleConnection(
  manifests: ManifestForHandleCheck[],
  sourceComponentId: string | undefined,
  sourceOutput: string,
  targetComponentId: string | undefined,
  targetInput: string,
  sourceNodeData?: Record<string, unknown>,
  targetNodeData?: Record<string, unknown>,
): void {
  const sourceManifest = manifests.find((m) => m.componentId === sourceComponentId);
  const targetManifest = manifests.find((m) => m.componentId === targetComponentId);
  const sourceOutputDef = sourceManifest?.outputs.find((o) => o.name === sourceOutput);
  const targetInputDef = targetManifest?.inputs.find((i) => i.name === targetInput);

  // Dynamic per-field handles (parity with flowGraph.validator.ts:688-743):
  // flow_input_trigger exposes one OUTPUT per declared __inputs field; flow_return
  // exposes one INPUT per declared __fields field. Not present in the static manifest.
  const dynamicOutputs = dynamicOutputHandleNames(sourceComponentId, sourceNodeData);
  const dynamicInputs = dynamicInputHandleNames(targetComponentId, targetNodeData);
  const isDynamicSource = !sourceOutputDef && dynamicOutputs.includes(sourceOutput);
  const isDynamicTarget = !targetInputDef && dynamicInputs.includes(targetInput);

  if (sourceManifest && !sourceOutputDef && !isDynamicSource) {
    const validOutputs = [...sourceManifest.outputs.map((o) => o.name), ...dynamicOutputs];
    throw new Error(`unknown output handle "${sourceOutput}" on component "${sourceComponentId}". Valid output handles: [${validOutputs.join(', ')}]`);
  }
  if (targetManifest && !targetInputDef && !isDynamicTarget) {
    const validInputs = [...targetManifest.inputs.map((i) => i.name), ...dynamicInputs];
    throw new Error(`unknown input handle "${targetInput}" on component "${targetComponentId}". Valid input handles: [${validInputs.join(', ')}]`);
  }

  // SECRET / noHandle guard on a REAL target input — runs regardless of a dynamic
  // source, so a caller-supplied flow-input field can never be wired into a secret
  // or non-handle input (mirrors validator :718-739; security-critical).
  if (targetInputDef) {
    const inputIsSecret = targetInputDef.type === InputTypeENUM.SECRET || targetInputDef.type === InputTypeENUM.SECRET_FILE;
    const inputIsNoHandle = targetInputDef.noHandle === true;
    if (inputIsSecret || inputIsNoHandle) {
      throw new Error(`input handle "${targetInput}" on component "${targetComponentId}" is not connectable by an edge — it is a ${inputIsSecret ? 'secret' : 'non-handle'} field. Set its value with set_field_value instead of adding an edge.`);
    }
  }

  // Either end dynamic → both ends are 'json' data; skip detailed type compat, but not
  // for an input that takes no edge at all, such as a connection (mirrors the validator).
  // Runtime Zod enforces the declared field types.
  if (isDynamicSource || isDynamicTarget) {
    const type = targetInputDef?.type as InputTypeENUM | undefined;
    if (type !== undefined && type !== InputTypeENUM.HANDLE && effectiveAcceptsForNonHandleInput(type).length === 0) throw notConnectable(targetComponentId, targetInput, type);
    return;
  }

  if (sourceOutputDef && targetInputDef) {
    // Mirror flowGraph.validator.ts source-type resolution: HANDLE outputs use
    // their declared handleType; everything else (DATA et al.) defaults to 'json'.
    const sourceType = sourceOutputDef.type === 'HANDLE' ? sourceOutputDef.handleType : (sourceOutputDef.handleType ?? 'json');

    const inputType = targetInputDef.type;
    const inputIsHandle = inputType === InputTypeENUM.HANDLE;

    // Effective accepts: HANDLE inputs use their declared accepts; every other
    // input type falls back to the shared per-type table. When the type is
    // unknown (no manifest type), stay lenient — we cannot validate it.
    let accepts: string[];
    if (inputIsHandle) {
      const a = targetInputDef.accepts;
      accepts = Array.isArray(a) ? [...a] : a !== undefined ? [a] : [];
    } else if (inputType !== undefined) {
      accepts = effectiveAcceptsForNonHandleInput(inputType);
    } else {
      return; // unknown input type — cannot validate, remain lenient
    }

    // Empty effective accepts => non-wirable field type
    // (TABLE / TAB / DATA_MAPPER_CONFIG / JSON_SCHEMA / CONNECTOR_INSTANCE, or a
    // HANDLE input that declares no accepts). Reject any edge into it.
    if (accepts.length === 0) {
      throw notConnectable(targetComponentId, targetInput, inputType);
    }

    // SVC-BUG-195 fix (folded): call wireTypeSatisfies UNGUARDED to mirror persist
    // (flowGraph.validator.ts:768). A HANDLE output with no declared handleType has
    // sourceType === undefined; persist treats that as a mismatch. The old
    // `sourceType &&` guard leniently skipped it, so assist accepted an edge persist
    // then aborted (HANDLE_TYPE_MISMATCH) — a parity-invariant violation. The cast
    // matches persist, which also passes a possibly-undefined sourceHandleType.
    if (!wireTypeSatisfies(sourceType as string, accepts)) {
      const acceptsStr = accepts.join(', ');
      if (sourceType === 'json' && accepts.includes('file')) {
        throw new Error(
          `handle-type mismatch: source "${sourceComponentId}.${sourceOutput}" emits "json" but target "${targetComponentId}.${targetInput}" accepts [${acceptsStr}]. Insert a "kineticflux.create_file" vertex between them — it consumes "json" on its "data" input and emits "file" on its "file" output.`,
        );
      }
      throw new Error(
        `handle-type mismatch: source "${sourceComponentId}.${sourceOutput}" emits "${sourceType}" but target "${targetComponentId}.${targetInput}" accepts [${acceptsStr}]. Pick an output whose handleType is in [${acceptsStr}], or insert an adapter component.`,
      );
    }
  }
}
