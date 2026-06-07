import type { FlowGraph } from '@kineticflux/shared-dto';

export interface AssistUndoAvailabilityDTO {
  available: boolean;
  messageId?: string;
  preGraph?: FlowGraph;
  /** The current draft graph the server read for the hash check (== post-turn graph when available). */
  currentGraph?: FlowGraph;
}

export interface AssistUndoResultDTO {
  revertedGraph: FlowGraph;
}
