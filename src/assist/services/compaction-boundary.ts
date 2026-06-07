import { AssistMessageRoleENUM } from '@kineticflux/shared-dto';
import type { AssistMessage } from '../entities/assist-message.entity.js';

export interface CompactionBoundary {
  toFold: AssistMessage[];
  kept: AssistMessage[];
}

/**
 * Split a verbatim message window into { toFold, kept } for rolling compaction.
 * INVARIANT: kept[0] is always a USER row (a clean turn start), so the kept window
 * is a self-contained, tool-pair-valid Anthropic sequence and the folded set ends
 * at a complete turn. Start from "keep the last `keepRecent` rows" and snap the
 * boundary FORWARD to the next USER row. A turn always begins with a USER row and is
 * bounded at MAX_DISPATCH_LOOPS tool calls, so a USER row is found within a few
 * positions; the "no USER row in the tail" branch is a safety net, not an expected path.
 */
export function computeCompactionBoundary(window: AssistMessage[], keepRecent: number): CompactionBoundary {
  if (window.length <= keepRecent) return { toFold: [], kept: window };
  let i = window.length - keepRecent;
  while (i < window.length && window[i].role !== AssistMessageRoleENUM.USER) i++;
  if (i >= window.length) return { toFold: [], kept: window }; // degenerate: no clean boundary in the tail
  return { toFold: window.slice(0, i), kept: window.slice(i) };
}
