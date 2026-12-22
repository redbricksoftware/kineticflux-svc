import { z } from 'zod';
import { FlowNode, InputTypeENUM } from '@kineticflux/shared-dto';
import { activeWhenMatches, withDefaults } from '../../../flows/services/inputAvailability.js';

export const SetupChecklistItemSchema = z.object({
  vertexId: z.string(),
  componentId: z.string(),
  displayName: z.string(),
  missingSecrets: z.array(z.object({ name: z.string(), label: z.string() })),
  missingConnector: z.object({ vendor: z.string() }).optional(),
});
export type SetupChecklistItem = z.infer<typeof SetupChecklistItemSchema>;

interface ScanInput {
  name: string;
  type: InputTypeENUM;
  required?: boolean;
  displayName?: string;
  vendor?: string;
  /** The default. */
  value?: unknown;
  activeWhen?: Record<string, string | number | boolean>;
}
interface ScanManifest {
  componentId: string;
  displayName: string;
  inputs: ScanInput[];
}
interface ComponentsLike {
  listManifests: () => ScanManifest[];
}

function isUnset(v: unknown): boolean {
  return v === undefined || v === null || v === '';
}

/**
 * For each generated node, report required secret/connector inputs that are unset
 * in its config, unless another choice on the step makes them unused (`activeWhen`). (Config values live on node.data alongside componentId). Drives the
 * guided credential pass. Pure — no mutation.
 */
export function buildSetupChecklist(nodes: FlowNode[], components: unknown): SetupChecklistItem[] {
  const manifests = (components as ComponentsLike).listManifests();
  const out: SetupChecklistItem[] = [];
  for (const node of nodes) {
    const data = node.data as Record<string, unknown>;
    const componentId = typeof data.componentId === 'string' ? data.componentId : undefined;
    const manifest = manifests.find((m) => m.componentId === componentId);
    if (!manifest || componentId === undefined) continue;
    const missingSecrets: Array<{ name: string; label: string }> = [];
    let missingConnector: { vendor: string } | undefined;
    const chosen = withDefaults(manifest.inputs, data);
    for (const input of manifest.inputs) {
      if (input.required !== true || !activeWhenMatches(input.activeWhen, chosen)) continue;
      if (!isUnset(data[input.name])) continue;
      if (input.type === InputTypeENUM.SECRET || input.type === InputTypeENUM.SECRET_FILE) {
        missingSecrets.push({ name: input.name, label: input.displayName ?? input.name });
      } else if (input.type === InputTypeENUM.CONNECTOR_INSTANCE && input.vendor) {
        missingConnector = { vendor: input.vendor };
      }
    }
    if (missingSecrets.length > 0 || missingConnector) {
      out.push({ vertexId: node.id, componentId, displayName: manifest.displayName, missingSecrets, ...(missingConnector ? { missingConnector } : {}) });
    }
  }
  return out;
}
