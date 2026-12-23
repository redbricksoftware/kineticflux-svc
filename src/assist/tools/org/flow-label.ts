import { cardName } from '../card-name.js';
import type { AssistToolContext } from '../types.js';

interface FlowsFindOneLike {
  findOne: (organizationId: string, flowId: string) => Promise<{ flowId: string; name: string }>;
}

/**
 * SVC-SEC-172: resolve a flowId to a human-recognizable `"Name" (uuid)` label for the
 * confirmation card, org-scoped. The org by-id operate tools (run_flow_by_id /
 * publish_flow_by_id) previously rendered only the opaque, model-supplied flowId, so a
 * hallucinated or prompt-injected id pointing at a DIFFERENT same-org flow sailed through
 * the human gate — the user had no recognizable name to reject. Resolving the name BEFORE
 * the gate closes that. `findOne` is org-scoped (a cross-org id 404s). Falls back to the
 * bare id only if resolution throws (a valid same-org id always resolves; a bogus id then
 * yields the same id-only card as before and the handler rejects it on confirm).
 */
export async function resolveFlowLabel(ctx: AssistToolContext, flowId: string): Promise<string> {
  try {
    const { name } = await (ctx.services.flows as FlowsFindOneLike).findOne(ctx.organizationId, flowId);
    return `${cardName(name)} (${flowId})`;
  } catch {
    return flowId;
  }
}
