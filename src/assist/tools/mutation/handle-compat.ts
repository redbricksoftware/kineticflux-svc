import { InputTypeENUM } from '@kineticflux/shared-dto';
import { effectiveAcceptsForNonHandleInput, wireTypeSatisfies } from '../../../flows/services/handle-accepts.js';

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
export function validateHandleConnection(manifests: ManifestForHandleCheck[], sourceComponentId: string | undefined, sourceOutput: string, targetComponentId: string | undefined, targetInput: string): void {
  const sourceManifest = manifests.find((m) => m.componentId === sourceComponentId);
  const targetManifest = manifests.find((m) => m.componentId === targetComponentId);
  let sourceOutputDef: ManifestOutputForHandle | undefined;
  let targetInputDef: ManifestInputForHandle | undefined;
  if (sourceManifest) {
    sourceOutputDef = sourceManifest.outputs.find((o) => o.name === sourceOutput);
    if (!sourceOutputDef) {
      const validOutputs = sourceManifest.outputs.map((o) => o.name);
      throw new Error(`unknown output handle "${sourceOutput}" on component "${sourceComponentId}". Valid output handles: [${validOutputs.join(', ')}]`);
    }
  }
  if (targetManifest) {
    targetInputDef = targetManifest.inputs.find((i) => i.name === targetInput);
    if (!targetInputDef) {
      const validInputs = targetManifest.inputs.map((i) => i.name);
      throw new Error(`unknown input handle "${targetInput}" on component "${targetComponentId}". Valid input handles: [${validInputs.join(', ')}]`);
    }
  }
  if (sourceOutputDef && targetInputDef) {
    // Mirror flowGraph.validator.ts source-type resolution: HANDLE outputs use
    // their declared handleType; everything else (DATA et al.) defaults to 'json'.
    const sourceType = sourceOutputDef.type === 'HANDLE' ? sourceOutputDef.handleType : (sourceOutputDef.handleType ?? 'json');

    const inputType = targetInputDef.type;
    const inputIsHandle = inputType === InputTypeENUM.HANDLE;
    const inputIsSecret = inputType === InputTypeENUM.SECRET || inputType === InputTypeENUM.SECRET_FILE;
    const inputIsNoHandle = targetInputDef.noHandle === true;

    // SECRET / noHandle inputs are never wirable (mirrors the persist validator's
    // INPUT_TYPE_INCOMPATIBLE branch).
    if (inputIsSecret || inputIsNoHandle) {
      throw new Error(`input handle "${targetInput}" on component "${targetComponentId}" is not connectable by an edge — it is a ${inputIsSecret ? 'secret' : 'non-handle'} field. Set its value with set_field_value instead of adding an edge.`);
    }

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
      throw new Error(
        `input handle "${targetInput}" on component "${targetComponentId}" is not connectable by an edge — it is a "${inputType}" field configured directly (e.g. via its modal / set_field_value), not wired. Remove this edge and set the value with set_field_value.`,
      );
    }

    if (sourceType && !wireTypeSatisfies(sourceType, accepts)) {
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
