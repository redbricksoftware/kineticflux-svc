import { z } from 'zod';
import { AssistToolNameENUM, InputTypeENUM, PermissionENUM } from '@kineticflux/shared-dto';
import { AssistToolDefinition } from '../types.js';
import { effectiveAcceptsForNonHandleInput, wireTypeSatisfies } from '../../../flows/services/handle-accepts.js';
import { ManifestForHandleCheck } from '../mutation/handle-compat.js';

const Input = z
  .object({
    componentId: z.string().min(1),
    inputName: z.string().min(1),
  })
  .strict();
// SVC-PERF-050: cap the result set so a common wire type (e.g. a DATA input) can't fan the
// full catalog — measured worst case ~1879 rows / ~100KB+ — into the model's context and burn
// the turn's token budget. Mirrors search_components' 25-cap; `truncated` tells the model more
// exist so it can narrow rather than assume the list is exhaustive.
const RESULT_CAP = 25;
const Output = z.object({
  compatibleOutputs: z.array(
    z.object({
      componentId: z.string(),
      outputName: z.string(),
      type: z.string(),
    }),
  ),
  truncated: z.boolean().optional(),
});

export const listCompatibleOutputsTool: AssistToolDefinition<z.infer<typeof Input>, z.infer<typeof Output>> = {
  name: AssistToolNameENUM.LIST_COMPATIBLE_OUTPUTS,
  description: 'Given a target component and one of its inputs, list all components in the catalog whose outputs would be type-compatible. Use to suggest sensible add_edge sources.',
  inputSchema: Input,
  outputSchema: Output,
  mcpReadOnly: true,
  mcpPermissions: PermissionENUM.ORGANIZATION_READ,
  mcpExtraInputSchema: z.object({ organizationId: z.string().uuid() }),
  surfaces: ['flow'],
  requiredPermissions: PermissionENUM.FLOW_READ,
  // Synchronous body wrapped so throws surface as rejected Promises (handler
  // contract) without a no-op async (require-await).
  handler: (args, ctx) =>
    Promise.resolve().then(() => {
      // Reuse the SAME manifest-shape type add_edge's handle-compat check uses
      // (ManifestForHandleCheck) — not a hand-rolled duplicate — so the two
      // call sites read `handleType`/`accepts` identically.
      const manifests = (ctx.services.components as { listManifests: () => ManifestForHandleCheck[] }).listManifests();
      const target = manifests.find((m) => m.componentId === args.componentId);
      if (!target) throw new Error(`unknown componentId: ${args.componentId}`);
      const targetInput = target.inputs.find((i) => i.name === args.inputName);
      if (!targetInput) throw new Error(`unknown inputName: ${args.inputName}`);

      // Effective accepts for the target input — SVC-BUG-198 fix: mirrors
      // add_edge / the persist validator exactly (handle-compat.ts:83-129,
      // flowGraph.validator.ts validateEdges), via the SAME canonical helper
      // (handle-accepts.ts) instead of comparing manifest discriminators.
      // HANDLE inputs use their declared `accepts`; every other wirable input
      // type falls back to the shared per-type table. Non-wirable field types
      // (TABLE / TAB / DATA_MAPPER_CONFIG / JSON_SCHEMA / CONNECTOR_INSTANCE /
      // SECRET*) resolve to [] and so exclude every output below — matching
      // add_edge's rejection of edges into them. An input with no manifest
      // type at all (defensive — never happens on a real manifest) also
      // resolves to [] since we cannot confidently suggest anything for it.
      // SVC-BUG-198 review-fix: noHandle guard — mirrors handle-compat.ts:71-77
      // exactly. `add_edge` (validateHandleConnection) rejects ANY edge into an
      // input where noHandle === true BEFORE it computes accepts, regardless of
      // the input's declared `type`. Without this guard a non-SECRET noHandle
      // input (e.g. loop.endVertexId, STRING) fell through to
      // effectiveAcceptsForNonHandleInput's per-type table and this tool
      // reported outputs as compatible for a field add_edge would refuse to
      // wire. SECRET / SECRET_FILE inputs already resolve to [] via
      // effectiveAcceptsForNonHandleInput's default case, so the net new
      // exclusion here is noHandle === true.
      const inputIsNoHandle = targetInput.noHandle === true;
      const inputIsHandle = targetInput.type === InputTypeENUM.HANDLE;
      let accepts: string[];
      if (inputIsNoHandle) {
        accepts = [];
      } else if (inputIsHandle) {
        const a = targetInput.accepts;
        accepts = Array.isArray(a) ? [...a] : a !== undefined ? [a] : [];
      } else if (targetInput.type !== undefined) {
        accepts = effectiveAcceptsForNonHandleInput(targetInput.type);
      } else {
        accepts = [];
      }

      const compatible: Array<{ componentId: string; outputName: string; type: string }> = [];
      for (const m of manifests) {
        for (const o of m.outputs ?? []) {
          // Wire type the output actually carries: HANDLE outputs use their
          // declared handleType (may be undefined — a HANDLE output with no
          // handleType never satisfies any accepts list, mirroring the
          // SVC-BUG-195 unguarded wireTypeSatisfies call in handle-compat.ts);
          // DATA (and anything else) defaults to 'json' when handleType is
          // unset, matching handle-compat.ts / flowGraph.validator.ts's
          // source-type resolution exactly.
          const sourceType = o.type === 'HANDLE' ? o.handleType : (o.handleType ?? 'json');
          if (wireTypeSatisfies(sourceType as string, accepts)) {
            // o.type is technically optional on the shared manifest-shape type
            // (ManifestOutputForHandle); every real manifest always sets it —
            // fall back to the resolved wire type defensively so the output
            // schema's required `type: string` still holds.
            compatible.push({ componentId: m.componentId, outputName: o.name, type: o.type ?? sourceType ?? 'DATA' });
          }
        }
      }
      // SVC-PERF-050: cap + truncated marker (see RESULT_CAP).
      if (compatible.length > RESULT_CAP) {
        return { compatibleOutputs: compatible.slice(0, RESULT_CAP), truncated: true };
      }
      return { compatibleOutputs: compatible };
    }),
};
