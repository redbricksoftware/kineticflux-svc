export interface ManifestOutputForHandle {
  name: string;
  type?: string;
  handleType?: string;
}
export interface ManifestInputForHandle {
  name: string;
  type?: string;
  accepts?: string | string[];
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
    const sourceType = sourceOutputDef.handleType ?? (sourceOutputDef.type === 'DATA' ? 'json' : undefined);
    const accepts = targetInputDef.accepts;
    const acceptsList = typeof accepts === 'string' ? [accepts] : (accepts ?? []);
    if (sourceType && acceptsList.length > 0 && !acceptsList.includes(sourceType)) {
      const acceptsStr = acceptsList.join(', ');
      if (sourceType === 'json' && acceptsList.includes('file')) {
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
