// svc/src/assist/tools/shared/resolve-component-notes.ts
export interface ComponentAiMetadataLike {
  resolveForComponent: (id: string) => Promise<{ aiSummary: string | null; aiSystemPromptNotes: string | null }>;
}

// Resolve a component's DB-merged aiSystemPromptNotes without ever throwing: the
// notes are auxiliary to the mutation, so a metadata-read failure must degrade to
// null, never reject a placement that already mutated the working graph.
// Shared by add_node (ASSIST-NOTES-1) and add_trigger (FLOWIO-TYPES review) — every
// tool that places a component-backed vertex resolves notes via this same path so
// the model gets the component's authoritative setup instructions (including, for
// generic.flow_input_trigger, the field type vocabulary) the instant it places it.
export async function resolveComponentNotesSafely(ctx: { services: { componentAiMetadata: unknown } }, componentId: string): Promise<string | null> {
  try {
    const svc = ctx.services.componentAiMetadata as ComponentAiMetadataLike;
    const resolved = await svc.resolveForComponent(componentId);
    return resolved.aiSystemPromptNotes;
  } catch {
    return null;
  }
}
