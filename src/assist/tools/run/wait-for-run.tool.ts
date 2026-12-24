import { z } from 'zod';
import { AssistToolNameENUM, PermissionENUM, RunStatusENUM } from '@kineticflux/shared-dto';
import type { AssistToolDefinition } from '../types.js';

// Terminal run statuses (kept local — no shared-dto enum-file edit, to avoid colliding
// with concurrent shared-dto work; mirrors RunStatusENUM's terminal set).
const TERMINAL: ReadonlySet<RunStatusENUM> = new Set([RunStatusENUM.SUCCEEDED, RunStatusENUM.FAILED, RunStatusENUM.TIMED_OUT, RunStatusENUM.CANCELLED]);
const POLL_INTERVAL_MS = 1_500;
const DEFAULT_TIMEOUT_MS = 60_000;
// Hard ceiling kept strictly UNDER the dispatch loop's per-iteration SDK timeout (90s)
// so a wait never wedges the SSE stream (5s margin).
const MAX_TIMEOUT_MS = 85_000;

const inputSchema = z.object({
  flowRunId: z.string().uuid(),
  timeoutMs: z.number().int().min(1_000).max(MAX_TIMEOUT_MS).optional(),
});

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });

type Out = { flowRunId: string; status: string; finished: boolean; hasError: boolean; timedOut: boolean };

export const waitForRunTool: AssistToolDefinition<z.infer<typeof inputSchema>, Out> = {
  name: AssistToolNameENUM.WAIT_FOR_RUN,
  description: `Block until a flow run reaches a terminal state (succeeded/failed/timed-out/cancelled) or the timeout elapses. Prefer this over polling get_run_status repeatedly. If still running when the timeout elapses, returns finished:false, timedOut:true — call again to keep waiting. Default timeout 60s, max ${MAX_TIMEOUT_MS / 1_000}s.`,
  inputSchema,
  surfaces: ['flow'],
  mcpReadOnly: true,
  mcpPermissions: PermissionENUM.FLOW_READ,
  mcpExtraInputSchema: z.object({ organizationId: z.string().uuid(), flowId: z.string().uuid() }),
  requiredPermissions: PermissionENUM.FLOW_READ,
  handler: async (args, ctx): Promise<Out> => {
    const timeoutMs = args.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      // svc-07-F1: pass flowId so each poll is constrained to the declared flow.
      const r = await ctx.services.runsQuery.getStatus(ctx.organizationId, args.flowRunId, { flowId: ctx.flowId });
      const status = r.status;
      if (TERMINAL.has(status)) {
        return { flowRunId: r.flowRunId, status: r.status, finished: true, hasError: r.hasError, timedOut: false };
      }
      if (Date.now() >= deadline) {
        return { flowRunId: r.flowRunId, status: r.status, finished: false, hasError: r.hasError, timedOut: true };
      }
      if (ctx.signal?.aborted) {
        return { flowRunId: r.flowRunId, status: r.status, finished: false, hasError: r.hasError, timedOut: false };
      }
      await sleep(Math.min(POLL_INTERVAL_MS, Math.max(0, deadline - Date.now())), ctx.signal);
    }
  },
};
