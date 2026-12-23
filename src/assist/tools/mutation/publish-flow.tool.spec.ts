import { ConflictException } from '@nestjs/common';
import { publishFlowTool } from './publish-flow.tool.js';
import { AssistToolContext } from '../types.js';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';

function buildCtx({ save = jest.fn(), publish }: { save?: jest.Mock; publish: jest.Mock }): AssistToolContext {
  return {
    organizationId: 'org',
    actorUserId: 'u',
    flowId: 'f',
    conversationId: 'c',
    messageId: 'm',
    workingFlowData: { nodes: [], edges: [] },
    emit: jest.fn(),
    saveWorkingFlow: save,
    services: { flows: { publish } } as never,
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
    const s = publishFlowTool.confirmationSummary?.({}, buildCtx({ publish: jest.fn() }));
    expect(s?.title).toMatch(/publish/i);
    expect(s?.detail).toMatch(/draft|runnable|published/i);
  });
  it('flushes the working flow BEFORE publishing, then maps the result', async () => {
    const save = jest.fn().mockResolvedValue(undefined);
    const publish = jest.fn().mockResolvedValue({ flowId: 'f', publishedVersionId: 'ver-2', publishedVersionNumber: 2, publishedAt: new Date('2026-06-06T12:00:00.000Z') });
    const ctx = buildCtx({ save, publish });
    const out = (await publishFlowTool.handler({}, ctx)) as { publishedVersionId: string; versionNumber: number; publishedAt: string };
    expect(out).toEqual({ publishedVersionId: 'ver-2', versionNumber: 2, publishedAt: '2026-06-06T12:00:00.000Z' });
    expect(save).toHaveBeenCalledWith({ always: true });
    // ordering: save invoked before publish
    expect(save.mock.invocationCallOrder[0]).toBeLessThan(publish.mock.invocationCallOrder[0]);
  });
  it('publishes the version that was saved, and saves again when the flow has another one by then (svc-955-04)', async () => {
    const stale = new ConflictException({ code: 'FLOW_VERSION_STALE' });
    const result = { publishedVersionId: 'v2', publishedVersionNumber: 2, publishedAt: new Date() };
    const versionsOf = (publish: jest.Mock) => publish.mock.calls.map((call: unknown[]) => call[3]);
    const saveTwice = () => jest.fn().mockResolvedValueOnce('v1').mockResolvedValueOnce('v2');

    // Only the place of a step was changed: the save gives the new version.
    const publish = jest.fn().mockRejectedValueOnce(stale).mockResolvedValueOnce(result);
    expect(await publishFlowTool.handler({}, buildCtx({ save: saveTwice(), publish }))).toMatchObject({ publishedVersionId: 'v2' });
    expect(versionsOf(publish)).toEqual(['v1', 'v2']);

    const always = jest.fn().mockRejectedValue(stale);
    await expect(publishFlowTool.handler({}, buildCtx({ save: saveTwice(), publish: always }))).rejects.toThrow('A person changed the flow');
    expect(always).toHaveBeenCalledTimes(2);

    // The model has not seen what was saved.
    const once = jest.fn().mockRejectedValue(stale);
    await expect(publishFlowTool.handler({}, buildCtx({ save: jest.fn().mockResolvedValueOnce('v1').mockRejectedValueOnce(new Error('not seen')), publish: once }))).rejects.toThrow('not seen');
    expect(once).toHaveBeenCalledTimes(1);
  });
  it('passes on warnings about steps that can never run (D26)', async () => {
    const warnings = [{ code: 'STEP_NEVER_RUNS', nodeId: 'n1', inputNames: ['value'] }];
    const publish = jest.fn().mockResolvedValue({ publishedVersionId: 'ver-2', publishedVersionNumber: 2, publishedAt: new Date(), warnings });
    const out = await publishFlowTool.handler({}, buildCtx({ publish }));
    expect(publishFlowTool.outputSchema!.parse(out)).toMatchObject({ warnings });
  });
  it('propagates NO_DRAFT_TO_PUBLISH from the publish service', async () => {
    const save = jest.fn().mockResolvedValue(undefined);
    const publish = jest.fn().mockRejectedValue(new Error('NO_DRAFT_TO_PUBLISH'));
    await expect(publishFlowTool.handler({}, buildCtx({ save, publish }))).rejects.toThrow(/NO_DRAFT_TO_PUBLISH/);
  });
});
