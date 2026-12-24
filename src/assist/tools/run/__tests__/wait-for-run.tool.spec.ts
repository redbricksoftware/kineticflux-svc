import { waitForRunTool } from '../wait-for-run.tool.js';
import { AssistToolContext } from '../../types.js';
import { AssistToolNameENUM, PermissionENUM, RunStatusENUM } from '@kineticflux/shared-dto';
import { TERMINAL_STATUSES } from '@kineticflux/shared-dto/agents/dto/run-terminal.dto';

function buildCtx(get: jest.Mock): AssistToolContext {
  return {
    organizationId: 'org-abc',
    actorUserId: 'u1',
    flowId: 'flow-1',
    conversationId: 'c1',
    messageId: 'm1',
    workingFlowData: { nodes: [], edges: [] },
    emit: jest.fn(),
    services: {
      components: {},
      flows: {},
      templates: {},
      secretRefs: {},
      componentAiMetadata: {},
      connectorInstances: {},
      connectorRegistry: {},
      runsEnqueue: {} as never,
      runsQuery: { getStatus: get } as unknown as AssistToolContext['services']['runsQuery'],
      runsRerun: {} as never,
      runsCancel: {} as never,
      runInspector: {} as never,
    },
  };
}

describe('wait_for_run tool', () => {
  it('is read-only with the MCP invariant fields + FLOW_READ', () => {
    expect(waitForRunTool.name).toBe(AssistToolNameENUM.WAIT_FOR_RUN);
    expect(waitForRunTool.mcpReadOnly).toBe(true);
    expect(waitForRunTool.mcpPermissions).toBe(PermissionENUM.FLOW_READ);
    expect(waitForRunTool.mcpExtraInputSchema).toBeDefined();
    expect(waitForRunTool.requiredPermissions).toBe(PermissionENUM.FLOW_READ);
  });
  it('returns finished:true immediately when already terminal', async () => {
    const get = jest.fn().mockResolvedValue({ flowRunId: 'r1', status: RunStatusENUM.FAILED, hasError: true });
    const out = await waitForRunTool.handler({ flowRunId: 'r1' }, buildCtx(get));
    // svc-07-F1: flowId is now passed as third arg.
    expect(get).toHaveBeenCalledWith('org-abc', 'r1', { flowId: 'flow-1' });
    expect(out).toEqual({ flowRunId: 'r1', status: RunStatusENUM.FAILED, finished: true, hasError: true, timedOut: false });
  });
  it('polls until terminal', async () => {
    const get = jest.fn().mockResolvedValueOnce({ flowRunId: 'r1', status: RunStatusENUM.RUNNING, hasError: false }).mockResolvedValueOnce({ flowRunId: 'r1', status: RunStatusENUM.SUCCEEDED, hasError: false });
    const out = (await waitForRunTool.handler({ flowRunId: 'r1', timeoutMs: 5000 }, buildCtx(get))) as {
      flowRunId: string;
      status: string;
      finished: boolean;
      hasError: boolean;
      timedOut: boolean;
    };
    expect(out.finished).toBe(true);
    expect(out.status).toBe(RunStatusENUM.SUCCEEDED);
    expect(get).toHaveBeenCalledTimes(2);
  }, 10_000);
  it('returns timedOut:true when never terminal before the deadline', async () => {
    const get = jest.fn().mockResolvedValue({ flowRunId: 'r1', status: RunStatusENUM.RUNNING, hasError: false });
    const out = await waitForRunTool.handler({ flowRunId: 'r1', timeoutMs: 1000 }, buildCtx(get));
    expect(out).toEqual({ flowRunId: 'r1', status: RunStatusENUM.RUNNING, finished: false, hasError: false, timedOut: true });
  }, 10_000);

  it('stops waiting when the user stops the turn', async () => {
    const stop = new AbortController();
    const get = jest.fn().mockResolvedValue({ flowRunId: 'r1', status: RunStatusENUM.RUNNING, hasError: false });
    const waiting = waitForRunTool.handler({ flowRunId: 'r1' }, { ...buildCtx(get), signal: stop.signal });
    setTimeout(() => stop.abort(), 20);
    expect(await waiting).toMatchObject({ finished: false, timedOut: false });
    expect(get).toHaveBeenCalledTimes(2);
  }, 3_000);

  // SVC-TEST-140: MAX_TIMEOUT_MS=85_000 exists to stay strictly under the 90s
  // per-iteration SDK/SSE timeout (5s margin) — nothing previously asserted
  // the bound, so bumping it past 90s would wedge live SSE with all tests green.
  describe('timeoutMs bounds (SVC-TEST-140)', () => {
    const VALID_RUN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

    it('rejects a timeoutMs above the 85s SSE-wedge ceiling', () => {
      const result = waitForRunTool.inputSchema.safeParse({ flowRunId: VALID_RUN_ID, timeoutMs: 85_001 });
      expect(result.success).toBe(false);
    });

    it('accepts the 85s ceiling exactly (MAX_TIMEOUT_MS)', () => {
      const result = waitForRunTool.inputSchema.safeParse({ flowRunId: VALID_RUN_ID, timeoutMs: 85_000 });
      expect(result.success).toBe(true);
    });

    it('rejects a timeoutMs below the 1s floor', () => {
      const result = waitForRunTool.inputSchema.safeParse({ flowRunId: VALID_RUN_ID, timeoutMs: 999 });
      expect(result.success).toBe(false);
    });

    it('defaults to a 60s wait when timeoutMs is omitted — neither shorter nor longer (fake timers)', async () => {
      jest.useFakeTimers();
      try {
        const get = jest.fn().mockResolvedValue({ flowRunId: 'r1', status: RunStatusENUM.RUNNING, hasError: false });
        let resolved = false;
        const promise = waitForRunTool.handler({ flowRunId: 'r1' }, buildCtx(get)).then((out) => {
          resolved = true;
          return out;
        });

        // Just under the DEFAULT_TIMEOUT_MS=60_000 deadline — must still be waiting.
        await jest.advanceTimersByTimeAsync(55_000);
        expect(resolved).toBe(false);

        // Push past the deadline — must now resolve as timed out.
        await jest.advanceTimersByTimeAsync(10_000);
        const out = await promise;
        expect(resolved).toBe(true);
        expect(out).toMatchObject({ finished: false, timedOut: true });
      } finally {
        jest.useRealTimers();
      }
    }, 20_000);
  });
});

// SVC-TEST-141: the tests above only ever exercised FAILED + SUCCEEDED. This
// table-tests EVERY RunStatusENUM value against the tool's local TERMINAL
// mirror (which cannot be imported directly — it's a module-private const —
// so behavior is the only observable signal) and cross-checks the terminal
// subset against shared-dto's canonical TERMINAL_STATUSES. Dropping CANCELLED
// from the local mirror (SVC-BUG-192), or shared-dto adding a new terminal
// status the mirror doesn't know about, previously made waits spin the full
// 85s with every test green.
describe('wait_for_run — TERMINAL status membership (SVC-TEST-141)', () => {
  it("sanity: shared-dto's canonical terminal set is exactly {SUCCEEDED, FAILED, TIMED_OUT, CANCELLED}", () => {
    expect(new Set(TERMINAL_STATUSES)).toEqual(new Set([RunStatusENUM.SUCCEEDED, RunStatusENUM.FAILED, RunStatusENUM.TIMED_OUT, RunStatusENUM.CANCELLED]));
  });

  it.each(TERMINAL_STATUSES.map((s) => [s]))('treats %s as terminal — resolves on the FIRST poll with finished:true, timedOut:false', async (status) => {
    const get = jest.fn().mockResolvedValue({ flowRunId: 'r1', status, hasError: false });
    const out = await waitForRunTool.handler({ flowRunId: 'r1' }, buildCtx(get));
    expect(out).toMatchObject({ finished: true, timedOut: false, status });
    expect(get).toHaveBeenCalledTimes(1);
  });

  const NON_TERMINAL = Object.values(RunStatusENUM).filter((s) => !(TERMINAL_STATUSES as readonly RunStatusENUM[]).includes(s));

  it('sanity: there is at least one non-terminal status to table-test against (QUEUED/RUNNING)', () => {
    expect(NON_TERMINAL.length).toBeGreaterThan(0);
  });

  it.each(NON_TERMINAL.map((s) => [s]))(
    'treats %s as NON-terminal — spins until the timeout instead of resolving early',
    async (status) => {
      const get = jest.fn().mockResolvedValue({ flowRunId: 'r1', status, hasError: false });
      const out = await waitForRunTool.handler({ flowRunId: 'r1', timeoutMs: 1000 }, buildCtx(get));
      expect(out).toMatchObject({ finished: false, timedOut: true, status });
    },
    10_000,
  );
});
