// svc/src/assist/tools/registry.ts
import { AssistToolDefinition } from './types';

/**
 * Single source of truth for Assist tools. Tasks 13-16 + 34 will populate the
 * array. The MCP server (Phase 2) will filter by `mcpReadOnly === true`.
 *
 * The export is `readonly` so the dispatcher cannot mutate it.
 */
export const ASSIST_TOOLS: ReadonlyArray<AssistToolDefinition<unknown, unknown>> = [];
