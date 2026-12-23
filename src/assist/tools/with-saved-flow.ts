import { flowNotSeen, isStaleVersion } from '../services/flow-changed-meanwhile.js';
import type { AssistToolContext } from './types.js';

/**
 * Saves the flow, and starts something with exactly the version that was saved (svc-955-04). `start` gets that
 * version and has to refuse, with FLOW_VERSION_STALE, when the flow has another one by then. In that case the
 * second save takes over what the person saved: it throws when the model has not seen it, and gives the new
 * version when only the place of a step is different.
 */
export async function withSavedFlow<T>(ctx: AssistToolContext, options: { always: boolean }, start: (versionId: string | null | undefined) => Promise<T>): Promise<T> {
  try {
    return await start(await ctx.saveWorkingFlow?.(options));
  } catch (e) {
    if (!isStaleVersion(e)) throw e;
  }
  try {
    return await start(await ctx.saveWorkingFlow?.({ always: true }));
  } catch (e) {
    throw isStaleVersion(e) ? flowNotSeen() : e;
  }
}
