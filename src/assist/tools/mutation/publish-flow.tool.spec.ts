import { publishFlowTool } from './publish-flow.tool.js';
import { AssistToolContext } from '../types.js';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';

function buildCtx(flows: { updateData: jest.Mock; publish: jest.Mock }): AssistToolContext {
  return {
    organizationId: 'org',
    actorUserId: 'u',
    flowId: 'f',
    conversationId: 'c',
    messageId: 'm',
    workingFlowData: { nodes: [], edges: [] },
    emit: jest.fn(),
    services: { flows } as never,
  };
}

describe('publish_flow tool', () => {
  it('is FLOW_PUBLISH, confirm-gated, mutating surface', () => {
    expect(publishFlowTool.name).toBe(AssistToolNameENUM.PUBLISH_FLOW);
    expect(publishFlowTool.requiredPermissions).toBe(PermissionENUM.FLOW_PUBLISH);
    expect(publishFlowTool.consequence).toBe('confirm');
    expect(publishFlowTool.mcpReadOnly).toBe(false);
  });
  it('confirmationSummary describes publishing the draft', () => {
    const s = publishFlowTool.confirmationSummary?.({}, buildCtx({ updateData: jest.fn(), publish: jest.fn() }));
    expect(s?.title).toMatch(/publish/i);
    expect(s?.detail).toMatch(/draft|runnable|published/i);
  });
  it('flushes the working flow BEFORE publishing, then maps the result', async () => {
    const updateData = jest.fn().mockResolvedValue(undefined);
    const publish = jest.fn().mockResolvedValue({ flowId: 'f', publishedVersionId: 'ver-2', publishedVersionNumber: 2, publishedAt: new Date('2026-06-06T12:00:00.000Z') });
    const ctx = { ...buildCtx({ updateData, publish }), guardSave: () => Promise.resolve() };
    const out = (await publishFlowTool.handler({}, ctx)) as { publishedVersionId: string; versionNumber: number; publishedAt: string };
    expect(out).toEqual({ publishedVersionId: 'ver-2', versionNumber: 2, publishedAt: '2026-06-06T12:00:00.000Z' });
    expect(updateData).toHaveBeenCalledWith('org', 'f', ctx.workingFlowData, 'u', ctx.guardSave);
    // ordering: updateData invoked before publish
    expect(updateData.mock.invocationCallOrder[0]).toBeLessThan(publish.mock.invocationCallOrder[0]);
  });
  it('passes on warnings about steps that can never run (D26)', async () => {
    const warnings = [{ code: 'STEP_NEVER_RUNS', nodeId: 'n1', inputNames: ['value'] }];
    const publish = jest.fn().mockResolvedValue({ publishedVersionId: 'ver-2', publishedVersionNumber: 2, publishedAt: new Date(), warnings });
    const out = await publishFlowTool.handler({}, buildCtx({ updateData: jest.fn(), publish }));
    expect(publishFlowTool.outputSchema!.parse(out)).toMatchObject({ warnings });
  });
  it('propagates NO_DRAFT_TO_PUBLISH from the publish service', async () => {
    const updateData = jest.fn().mockResolvedValue(undefined);
    const publish = jest.fn().mockRejectedValue(new Error('NO_DRAFT_TO_PUBLISH'));
    await expect(publishFlowTool.handler({}, buildCtx({ updateData, publish }))).rejects.toThrow(/NO_DRAFT_TO_PUBLISH/);
  });
});
