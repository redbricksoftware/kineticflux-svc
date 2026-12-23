import { publishFlowByIdTool } from '../publish-flow-by-id.tool.js';
import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import type { AssistToolContext } from '../../types.js';

function buildCtx(overrides: Partial<AssistToolContext> = {}): AssistToolContext {
  return {
    organizationId: 'org-1',
    actorUserId: 'u-1',
    conversationId: 'c-1',
    messageId: 'm-1',
    emit: jest.fn(),
    services: {
      components: {},
      flows: {},
      templates: {},
      secretRefs: {},
      componentAiMetadata: {},
      connectorInstances: {},
      connectorRegistry: {},
      runsEnqueue: {} as AssistToolContext['services']['runsEnqueue'],
      runsQuery: {} as AssistToolContext['services']['runsQuery'],
      runsRerun: {} as AssistToolContext['services']['runsRerun'],
      runsCancel: {} as AssistToolContext['services']['runsCancel'],
      runInspector: {} as AssistToolContext['services']['runInspector'],
    },
    ...overrides,
  };
}

const FLOW_ID = '22222222-2222-2222-2222-222222222222';
const PUBLISHED_AT = new Date('2026-06-14T10:00:00Z');

describe('publish_flow_by_id org tool', () => {
  it('has the correct name', () => {
    expect(publishFlowByIdTool.name).toBe(AssistToolNameENUM.PUBLISH_FLOW_BY_ID);
  });

  it('surfaces deep-equals [org]', () => {
    expect(publishFlowByIdTool.surfaces).toEqual(['org']);
  });

  it('requires FLOW_PUBLISH permission', () => {
    expect(publishFlowByIdTool.requiredPermissions).toBe(PermissionENUM.FLOW_PUBLISH);
  });

  it('consequence is confirm', () => {
    expect(publishFlowByIdTool.consequence).toBe('confirm');
  });

  it('does NOT have consequenceFor (static consequence)', () => {
    expect(publishFlowByIdTool.consequenceFor).toBeUndefined();
  });

  it('calls findOne for org-guard then publish and maps the result', async () => {
    const findOne = jest.fn().mockResolvedValue({ flowId: FLOW_ID, name: 'My Flow' });
    const publish = jest.fn().mockResolvedValue({
      publishedVersionId: 'ver-1',
      publishedVersionNumber: 3,
      publishedAt: PUBLISHED_AT,
    });
    const ctx = buildCtx({ confirmedVersionId: 'ver-1', services: { ...buildCtx().services, flows: { findOne, publish } } });
    const result = await publishFlowByIdTool.handler({ flowId: FLOW_ID }, ctx);
    expect(findOne).toHaveBeenCalledWith('org-1', FLOW_ID);
    expect(publish).toHaveBeenCalledWith('org-1', FLOW_ID, 'u-1', 'ver-1');
    expect(result).toEqual({
      publishedVersionId: 'ver-1',
      versionNumber: 3,
      publishedAt: PUBLISHED_AT.toISOString(),
    });
  });

  it('passes on warnings about steps that can never run (D26)', async () => {
    const warnings = [{ code: 'STEP_NEVER_RUNS', nodeId: 'n1', inputNames: ['value'] }];
    const flows = { findOne: jest.fn().mockResolvedValue({}), publish: jest.fn().mockResolvedValue({ publishedVersionId: 'v', publishedVersionNumber: 3, publishedAt: PUBLISHED_AT, warnings }) };
    const out = await publishFlowByIdTool.handler({ flowId: FLOW_ID }, buildCtx({ services: { ...buildCtx().services, flows } }));
    expect(publishFlowByIdTool.outputSchema!.parse(out)).toMatchObject({ warnings });
  });

  it('propagates NotFoundException from findOne (org-guard) without calling publish', async () => {
    const findOne = jest.fn().mockRejectedValue(new Error('Flow not found'));
    const publish = jest.fn();
    const ctx = buildCtx({
      services: { ...buildCtx().services, flows: { findOne, publish } },
    });
    await expect(publishFlowByIdTool.handler({ flowId: FLOW_ID }, ctx)).rejects.toThrow('Flow not found');
    expect(publish).not.toHaveBeenCalled();
  });

  // SVC-SEC-172: the publish confirmation card resolves the flow's real NAME (org-scoped)
  // before the gate so the user confirms against a recognizable flow, not an opaque UUID.
  it('resolveConfirmationSummary resolves the flow name server-side and renders name + id', async () => {
    const findOne = jest.fn().mockResolvedValue({ flowId: FLOW_ID, name: 'Billing Export' });
    const ctx = buildCtx({ services: { ...buildCtx().services, flows: { findOne } } });
    const summary = await publishFlowByIdTool.resolveConfirmationSummary?.({ flowId: FLOW_ID }, ctx);
    expect(findOne).toHaveBeenCalledWith('org-1', FLOW_ID);
    expect(summary?.detail).toContain('Billing Export');
    expect(summary?.detail).toContain(FLOW_ID);
  });

  it('resolveConfirmationSummary falls back to the bare id if name resolution fails', async () => {
    const findOne = jest.fn().mockRejectedValue(new Error('not found'));
    const ctx = buildCtx({ services: { ...buildCtx().services, flows: { findOne } } });
    const summary = await publishFlowByIdTool.resolveConfirmationSummary?.({ flowId: FLOW_ID }, ctx);
    expect(summary?.detail).toContain(FLOW_ID);
  });
});
