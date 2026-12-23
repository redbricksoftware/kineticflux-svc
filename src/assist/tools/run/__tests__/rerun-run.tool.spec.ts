import { NotFoundException } from '@nestjs/common';
import { rerunRunTool } from '../rerun-run.tool.js';
import { AssistToolContext } from '../../types.js';
import { AssistToolNameENUM, PermissionENUM, RerunVersionModeENUM, RunStatusENUM } from '@kineticflux/shared-dto';

const { ORIGINAL } = RerunVersionModeENUM;
const VALID_UUID = '00000000-0000-0000-0000-000000000004';

function buildCtx(rerunImpl: jest.Mock = jest.fn()): AssistToolContext {
  return {
    organizationId: 'org-abc',
    actorUserId: 'user-xyz',
    flowId: 'flow-123',
    conversationId: 'conv-1',
    messageId: 'msg-1',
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
      runsEnqueue: {} as unknown as AssistToolContext['services']['runsEnqueue'],
      runsQuery: {} as unknown as AssistToolContext['services']['runsQuery'],
      runsRerun: {
        rerun: rerunImpl,
      } as unknown as AssistToolContext['services']['runsRerun'],
      runsCancel: {} as unknown as AssistToolContext['services']['runsCancel'],
      runInspector: {} as unknown as AssistToolContext['services']['runInspector'],
    },
  };
}

describe('rerun_run tool', () => {
  it('has the correct name and is not read-only', () => {
    expect(rerunRunTool.name).toBe(AssistToolNameENUM.RERUN_RUN);
    expect(rerunRunTool.mcpReadOnly).toBe(false);
  });

  it('requires FLOW_EXECUTE permission', () => {
    expect(rerunRunTool.requiredPermissions).toBe(PermissionENUM.FLOW_EXECUTE);
  });

  it('has consequence confirm', () => {
    expect(rerunRunTool.consequence).toBe('confirm');
  });

  describe('the card says what will run (svc-016-06)', () => {
    const card = (versionMode: RerunVersionModeENUM | undefined, get: jest.Mock, inputs?: Record<string, unknown>) => {
      const ctx = buildCtx();
      ctx.services.runsQuery = { get } as never;
      ctx.services.flows = { findOne: () => Promise.resolve({ name: 'Pay invoices' }) };
      return rerunRunTool.resolveConfirmationSummary!({ flowRunId: VALID_UUID, versionMode, inputs }, ctx);
    };
    const found = jest.fn().mockResolvedValue({ flowId: 'flow-9', flowVersionNumber: 3 });

    it('names the flow, production, both versions and the inputs', async () => {
      const { title, detail } = await card(undefined, found, { amount: 12 });
      expect(title).toBe('Re-run in production');
      expect(detail).toBe(`Run "Pay invoices" (flow-9) again in production, after run ${VALID_UUID}, which ran version 3. It uses the version that is published now, which can differ from that of the run. Inputs: {"amount":12}`);
      expect(found).toHaveBeenCalledWith('org-abc', VALID_UUID);
    });

    it('says that the version of the run is used', async () => {
      expect((await card(ORIGINAL, found)).detail).toMatch(/It uses the version of that run\.$/);
    });

    it('is still shown when the run cannot be read', async () => {
      expect((await card(undefined, jest.fn().mockRejectedValue(new Error('gone')))).detail).toContain(`Run the flow again in production, after run ${VALID_UUID}.`);
    });
  });

  describe('the yes is for the version that was published when it was asked (svc-016-06)', () => {
    const confirms = (versionMode: RerunVersionModeENUM | undefined, get: jest.Mock) => {
      const ctx = buildCtx();
      ctx.services.runsQuery = { get } as never;
      return Promise.resolve(rerunRunTool.confirmsVersionOf!({ flowRunId: VALID_UUID, versionMode }, ctx));
    };

    it('of the flow of that run', async () => {
      expect(await confirms(undefined, jest.fn().mockResolvedValue({ flowId: 'flow-9' }))).toEqual({ flowId: 'flow-9', which: 'published' });
    });

    it('not for the version of the run, which cannot change, nor for a run that does not exist', async () => {
      expect(await confirms(ORIGINAL, jest.fn().mockResolvedValue({ flowId: 'flow-9' }))).toBeUndefined();
      expect(await confirms(undefined, jest.fn().mockRejectedValue(new NotFoundException()))).toBeUndefined();
    });

    it('does not take a failed read for a run that does not exist', async () => {
      await expect(confirms(undefined, jest.fn().mockRejectedValue(new Error('down')))).rejects.toThrow('down');
    });

    it('is passed on to the run', async () => {
      const rerun = jest.fn().mockResolvedValue({ flowRunId: 'r', status: RunStatusENUM.QUEUED });
      await rerunRunTool.handler({ flowRunId: VALID_UUID }, { ...buildCtx(rerun), confirmedVersionId: 'v7' });
      expect(rerun).toHaveBeenCalledWith('org-abc', VALID_UUID, { inputs: undefined, versionMode: undefined }, 'user-xyz', { autoRetry: false, expectedVersionId: 'v7' });
    });
  });

  it('runs the version that was asked for', async () => {
    const rerun = jest.fn().mockResolvedValue({ flowRunId: 'r', status: RunStatusENUM.QUEUED });
    await rerunRunTool.handler({ flowRunId: VALID_UUID, versionMode: ORIGINAL }, buildCtx(rerun));
    expect(rerun).toHaveBeenCalledWith('org-abc', VALID_UUID, { inputs: undefined, versionMode: ORIGINAL }, 'user-xyz', { autoRetry: false });
  });

  it('calls runsRerun.rerun with orgId, flowRunId, inputs, and actorUserId', async () => {
    const rerun = jest.fn().mockResolvedValue({ flowRunId: 'new-run-id', status: RunStatusENUM.QUEUED });
    const ctx = buildCtx(rerun);
    const inputs = { key: 'value' };
    await rerunRunTool.handler({ flowRunId: VALID_UUID, inputs }, ctx);
    expect(rerun).toHaveBeenCalledWith('org-abc', VALID_UUID, { inputs }, 'user-xyz', { autoRetry: false });
  });

  it('passes inputs as undefined when not provided', async () => {
    const rerun = jest.fn().mockResolvedValue({ flowRunId: 'new-run-id', status: RunStatusENUM.QUEUED });
    const ctx = buildCtx(rerun);
    await rerunRunTool.handler({ flowRunId: VALID_UUID }, ctx);
    expect(rerun).toHaveBeenCalledWith('org-abc', VALID_UUID, { inputs: undefined }, 'user-xyz', { autoRetry: false });
  });

  it('returns flowRunId and status from the rerun result', async () => {
    const rerun = jest.fn().mockResolvedValue({ flowRunId: 'new-run-xyz', status: RunStatusENUM.RUNNING });
    const ctx = buildCtx(rerun);
    const result = (await rerunRunTool.handler({ flowRunId: VALID_UUID }, ctx)) as { flowRunId: string; status: string };
    expect(result).toEqual({ flowRunId: 'new-run-xyz', status: RunStatusENUM.RUNNING });
  });

  it('threads actorUserId from ctx to runsRerun', async () => {
    const rerun = jest.fn().mockResolvedValue({ flowRunId: 'r', status: RunStatusENUM.QUEUED });
    const ctx = buildCtx(rerun);
    await rerunRunTool.handler({ flowRunId: VALID_UUID }, ctx);
    expect(rerun).toHaveBeenCalledWith('org-abc', VALID_UUID, expect.any(Object), 'user-xyz', { autoRetry: false });
  });
});
