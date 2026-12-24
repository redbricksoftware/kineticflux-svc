import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Flow, FlowIoTypeENUM, FlowRun, FlowRunKindENUM, FlowVersion, RerunInputModeENUM, RerunVersionModeENUM, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import type { FlowInterfaceDTO } from '@kineticflux/shared-dto/runs/flowInterface.dto';
import { Repository, SelectQueryBuilder } from 'typeorm';
import { RunsEnqueueService } from './runsEnqueue.service.js';
import { RunsRerunService } from './runsRerun.service.js';
import { PayloadOffloadService } from '../../payloadOffload/services/payloadOffload.service.js';

describe('RunsRerunService', () => {
  let service: RunsRerunService;
  let runsReadRepo: jest.Mocked<Pick<Repository<FlowRun>, 'createQueryBuilder'>>;
  let flowVersionReadRepo: jest.Mocked<Pick<Repository<FlowVersion>, 'findOne'>>;
  let flowReadRepo: jest.Mocked<Pick<Repository<Flow>, 'findOne'>>;
  const enqueue = { enqueue: jest.fn() };
  // Default: inputsOf is a pass-through (inputs were not offloaded).
  const payloadOffload = { inputsOf: jest.fn((run: { inputs: unknown }) => Promise.resolve(run.inputs)) };

  // rerun() loads the original run via createQueryBuilder (addSelect back the
  // select:false flowSnapshot) rather than findOne — mirror RunsQueryService.get's
  // spec convention (where/addSelect/getOne chain returning `this`).
  type OriginalQbMock = {
    where: jest.Mock;
    addSelect: jest.Mock;
    getOne: jest.Mock<Promise<FlowRun | null>, []>;
  };
  function makeOriginalQb(row: FlowRun | null): OriginalQbMock {
    return {
      where: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      getOne: jest.fn<Promise<FlowRun | null>, []>().mockResolvedValue(row),
    };
  }

  beforeEach(async () => {
    enqueue.enqueue.mockReset();
    payloadOffload.inputsOf.mockReset();
    payloadOffload.inputsOf.mockImplementation((run: { inputs: unknown }) => Promise.resolve(run.inputs));
    runsReadRepo = { createQueryBuilder: jest.fn() };
    flowVersionReadRepo = { findOne: jest.fn() };
    flowReadRepo = { findOne: jest.fn() };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        RunsRerunService,
        { provide: getRepositoryToken(FlowRun, 'read'), useValue: runsReadRepo },
        { provide: getRepositoryToken(FlowVersion, 'read'), useValue: flowVersionReadRepo },
        { provide: getRepositoryToken(Flow, 'read'), useValue: flowReadRepo },
        { provide: RunsEnqueueService, useValue: enqueue },
        { provide: PayloadOffloadService, useValue: payloadOffload },
      ],
    }).compile();

    service = moduleRef.get(RunsRerunService);
  });

  function mockOriginal(row: FlowRun | null) {
    const qb = makeOriginalQb(row);
    runsReadRepo.createQueryBuilder.mockReturnValueOnce(qb as unknown as SelectQueryBuilder<FlowRun>);
    return qb;
  }

  interface OriginalFixtureOverrides {
    status?: RunStatusENUM;
    kind?: FlowRunKindENUM;
    inputs?: object;
    flowVersionId?: string | null;
    flowSnapshot?: object | null;
    timeoutSeconds?: number | null;
    priorityTier?: RunPriorityTierENUM;
    autoRetry?: boolean;
    maxRetries?: number;
    rootFlowRunId?: string | null;
  }

  const baseOriginal = {
    flowRunId: 'fr-orig',
    organizationId: 'org-1',
    flowId: 'flow-1',
    status: RunStatusENUM.FAILED,
    kind: FlowRunKindENUM.FULL,
    inputs: { hello: 'world' } as object,
    flowVersionId: 'fv-orig' as string | null,
    flowSnapshot: { nodes: [], edges: [] } as object | null,
    timeoutSeconds: 120 as number | null,
    priorityTier: RunPriorityTierENUM.HIGH,
    autoRetry: false,
    maxRetries: 5,
    rootFlowRunId: null as string | null,
    triggeredBy: RunTriggerENUM.API,
    actorUserId: null,
    parentFlowRunId: null,
  };

  function buildOriginal(overrides: OriginalFixtureOverrides = {}): FlowRun {
    return { ...baseOriginal, ...overrides } as unknown as FlowRun;
  }

  function callableInterface(required: boolean): FlowInterfaceDTO {
    return {
      callable: true,
      inputs: [{ name: 'userName', type: FlowIoTypeENUM.STRING, required }],
      outputs: [],
      hash: 'h1',
    };
  }

  // ── Not found ──────────────────────────────────────────────────────────
  it('throws NotFoundException when the original run is not found in this org', async () => {
    mockOriginal(null);
    await expect(service.rerun('org-1', 'fr-orig', {})).rejects.toThrow(NotFoundException);
    expect(enqueue.enqueue).not.toHaveBeenCalled();
  });

  // ── Terminal-status gate ──────────────────────────────────────────────
  it.each([RunStatusENUM.QUEUED, RunStatusENUM.RUNNING])('throws ConflictException RUN_NOT_TERMINAL when original status is %s', async (status) => {
    mockOriginal(buildOriginal({ status }));
    await expect(service.rerun('org-1', 'fr-orig', {})).rejects.toMatchObject({ status: 409, response: { code: 'RUN_NOT_TERMINAL' } });
    expect(enqueue.enqueue).not.toHaveBeenCalled();
  });

  it.each([RunStatusENUM.SUCCEEDED, RunStatusENUM.FAILED, RunStatusENUM.TIMED_OUT, RunStatusENUM.CANCELLED])('allows rerun when original status is terminal (%s)', async (status) => {
    mockOriginal(buildOriginal({ status, inputs: {} }));
    enqueue.enqueue.mockResolvedValueOnce({ flowRunId: 'fr-new' });
    flowReadRepo.findOne.mockResolvedValueOnce(null); // no published version -> loadPublishedInterface returns null -> not required
    await expect(service.rerun('org-1', 'fr-orig', {})).resolves.toEqual({ flowRunId: 'fr-new' });
  });

  // ── Run-kind gate (FULL-only allowlist) ────────────────────────────────
  it('throws ConflictException PARTIAL_RUN_NOT_RERUNNABLE for a PARTIAL-kind original', async () => {
    mockOriginal(buildOriginal({ kind: FlowRunKindENUM.PARTIAL }));
    await expect(service.rerun('org-1', 'fr-orig', {})).rejects.toMatchObject({ status: 409, response: { code: 'PARTIAL_RUN_NOT_RERUNNABLE' } });
    expect(enqueue.enqueue).not.toHaveBeenCalled();
  });

  it('refuses a SINGLE_VERTEX original — rerunning it as a full run would execute the whole graph', async () => {
    // The gate is an allowlist (kind must be FULL), so a non-FULL kind that is
    // not PARTIAL is still refused rather than falling through.
    mockOriginal(buildOriginal({ kind: FlowRunKindENUM.SINGLE_VERTEX }));
    await expect(service.rerun('org-1', 'fr-orig', {})).rejects.toMatchObject({ status: 409, response: { code: 'RUN_KIND_NOT_RERUNNABLE' } });
    expect(enqueue.enqueue).not.toHaveBeenCalled();
  });

  // ── inputMode ORIGINAL with no stored inputs ──────────────────────────
  it('throws BadRequestException NO_ORIGINAL_INPUTS when inputMode=ORIGINAL but stored inputs are empty', async () => {
    mockOriginal(buildOriginal({ inputs: {} }));
    await expect(service.rerun('org-1', 'fr-orig', { inputMode: RerunInputModeENUM.ORIGINAL })).rejects.toMatchObject({ status: 400, response: { code: 'NO_ORIGINAL_INPUTS' } });
    expect(enqueue.enqueue).not.toHaveBeenCalled();
  });

  // ── inputMode NONE with a flow that requires input ────────────────────
  it('throws ConflictException FLOW_REQUIRES_INPUT when inputMode=NONE and versionMode=CURRENT published interface requires input', async () => {
    mockOriginal(buildOriginal({ inputs: {} }));
    // Call #1: the original-version lookup by original.flowVersionId, always performed
    // regardless of versionMode — unused here since versionMode defaults to CURRENT.
    flowVersionReadRepo.findOne.mockResolvedValueOnce({ flowVersionId: 'fv-orig', flowInterface: null } as unknown as FlowVersion);
    flowReadRepo.findOne.mockResolvedValueOnce({ flowId: 'flow-1', publishedVersionId: 'fv-published' } as unknown as Flow);
    // Call #2: loadPublishedInterface's lookup — this is the one that governs the gate.
    flowVersionReadRepo.findOne.mockResolvedValueOnce({ flowVersionId: 'fv-published', flowInterface: callableInterface(true) } as unknown as FlowVersion);

    await expect(service.rerun('org-1', 'fr-orig', { inputMode: RerunInputModeENUM.NONE })).rejects.toMatchObject({ status: 409, response: { code: 'FLOW_REQUIRES_INPUT' } });
    expect(enqueue.enqueue).not.toHaveBeenCalled();
    expect(flowReadRepo.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: { flowId: 'flow-1', organizationId: 'org-1' } }));
  });

  it('throws ConflictException FLOW_REQUIRES_INPUT when inputMode=NONE and versionMode=ORIGINAL original interface requires input', async () => {
    mockOriginal(buildOriginal({ inputs: {} }));
    flowVersionReadRepo.findOne.mockResolvedValueOnce({ flowVersionId: 'fv-orig', flowInterface: callableInterface(true) } as unknown as FlowVersion);

    await expect(service.rerun('org-1', 'fr-orig', { inputMode: RerunInputModeENUM.NONE, versionMode: RerunVersionModeENUM.ORIGINAL })).rejects.toMatchObject({ status: 409, response: { code: 'FLOW_REQUIRES_INPUT' } });
    expect(enqueue.enqueue).not.toHaveBeenCalled();
    expect(flowVersionReadRepo.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: { flowVersionId: 'fv-orig', organizationId: 'org-1' } }));
    // versionMode=ORIGINAL judges the ORIGINAL version's interface, never the flow's current published one.
    expect(flowReadRepo.findOne).not.toHaveBeenCalled();
  });

  it('allows inputMode=NONE when the flow interface has no required inputs', async () => {
    mockOriginal(buildOriginal({ inputs: {} }));
    // Call #1: the always-performed original-version lookup (unused, versionMode=CURRENT).
    flowVersionReadRepo.findOne.mockResolvedValueOnce({ flowVersionId: 'fv-orig', flowInterface: null } as unknown as FlowVersion);
    flowReadRepo.findOne.mockResolvedValueOnce({ flowId: 'flow-1', publishedVersionId: 'fv-published' } as unknown as Flow);
    // Call #2: loadPublishedInterface's lookup — the one that governs the gate.
    flowVersionReadRepo.findOne.mockResolvedValueOnce({ flowVersionId: 'fv-published', flowInterface: callableInterface(false) } as unknown as FlowVersion);
    enqueue.enqueue.mockResolvedValueOnce({ flowRunId: 'fr-new' });

    await service.rerun('org-1', 'fr-orig', { inputMode: RerunInputModeENUM.NONE });

    expect(enqueue.enqueue).toHaveBeenCalledWith(expect.objectContaining({ inputs: {} }));
  });

  it('allows inputMode=NONE when the flow has no published version (non-callable / unpublished)', async () => {
    mockOriginal(buildOriginal({ inputs: {} }));
    // Call #1: the always-performed original-version lookup (unused, versionMode=CURRENT).
    flowVersionReadRepo.findOne.mockResolvedValueOnce({ flowVersionId: 'fv-orig', flowInterface: null } as unknown as FlowVersion);
    flowReadRepo.findOne.mockResolvedValueOnce({ flowId: 'flow-1', publishedVersionId: null } as unknown as Flow);
    enqueue.enqueue.mockResolvedValueOnce({ flowRunId: 'fr-new' });

    await service.rerun('org-1', 'fr-orig', { inputMode: RerunInputModeENUM.NONE });

    expect(enqueue.enqueue).toHaveBeenCalledWith(expect.objectContaining({ inputs: {} }));
    // loadPublishedInterface short-circuits on a null publishedVersionId, so
    // flowVersionReadRepo is only hit once (the original-version lookup above).
    expect(flowVersionReadRepo.findOne).toHaveBeenCalledTimes(1);
  });

  // ── Default inputMode resolution ──────────────────────────────────────
  it('defaults to inputMode ORIGINAL and replays rehydrated stored inputs when present', async () => {
    const qb = mockOriginal(buildOriginal({ inputs: { $ref: 's3://x', sizeBytes: 999 } }));
    payloadOffload.inputsOf.mockResolvedValueOnce({ big: 'payload' });
    enqueue.enqueue.mockResolvedValueOnce({ flowRunId: 'fr-new' });

    await service.rerun('org-1', 'fr-orig', {});

    expect(qb.addSelect).toHaveBeenCalledWith(expect.arrayContaining(['run.offloadedInputsKey']));
    expect(payloadOffload.inputsOf).toHaveBeenCalledWith(expect.objectContaining({ inputs: { $ref: 's3://x', sizeBytes: 999 } }));
    expect(enqueue.enqueue).toHaveBeenCalledWith(expect.objectContaining({ inputs: { big: 'payload' } }));
  });

  it('defaults to inputMode NONE with inputs:{} when stored inputs are absent, and skips the required-input gate when the flow has no required fields', async () => {
    mockOriginal(buildOriginal({ inputs: {} }));
    flowReadRepo.findOne.mockResolvedValueOnce({ flowId: 'flow-1', publishedVersionId: 'fv-published' } as unknown as Flow);
    flowVersionReadRepo.findOne.mockResolvedValueOnce({ flowVersionId: 'fv-published', flowInterface: callableInterface(false) } as unknown as FlowVersion);
    enqueue.enqueue.mockResolvedValueOnce({ flowRunId: 'fr-new' });

    await service.rerun('org-1', 'fr-orig', {});

    expect(enqueue.enqueue).toHaveBeenCalledWith(expect.objectContaining({ inputs: {} }));
  });

  it('replays the inputs as those of the conversation they came from (svc-098-01, svc-098-02)', async () => {
    const talk = { sessionId: 'C1:123', principalId: 'U1' };
    enqueue.enqueue.mockResolvedValue({ flowRunId: 'fr-new' });
    mockOriginal(Object.assign(buildOriginal(), talk));
    await service.rerun('org-1', 'fr-orig', {}, 'user-1');
    expect(enqueue.enqueue).toHaveBeenLastCalledWith(expect.objectContaining({ ...talk, replay: true }));

    mockOriginal(Object.assign(buildOriginal(), talk));
    await service.rerun('org-1', 'fr-orig', { inputs: { other: 1 } }, 'user-1');
    expect(enqueue.enqueue).toHaveBeenLastCalledWith(expect.not.objectContaining({ sessionId: 'C1:123' }));
    expect(enqueue.enqueue).toHaveBeenLastCalledWith(expect.objectContaining({ replay: false }));
  });

  // ── Legacy body.inputs override (API-only escape hatch) ───────────────
  it('honors the legacy body.inputs override as the final enqueued inputs', async () => {
    mockOriginal(buildOriginal());
    enqueue.enqueue.mockResolvedValueOnce({ flowRunId: 'fr-new' });

    await service.rerun('org-1', 'fr-orig', { inputs: { override: true } }, 'user-7');

    expect(enqueue.enqueue).toHaveBeenCalledWith(expect.objectContaining({ inputs: { override: true }, actorUserId: 'user-7' }));
  });

  // ── FIX 1 (rerunux-task-3 round 2, owner decision): body.inputs is a de-facto
  // third input mode that bypasses BOTH input-mode gates entirely — the supplied
  // inputs flow straight to enqueue(), which still runs its own callable-interface
  // validation (422) as the correctness guard. ──────────────────────────────
  it('body.inputs bypasses NO_ORIGINAL_INPUTS even with empty stored inputs and explicit inputMode=ORIGINAL', async () => {
    mockOriginal(buildOriginal({ inputs: {} }));
    enqueue.enqueue.mockResolvedValueOnce({ flowRunId: 'fr-new' });

    await expect(service.rerun('org-1', 'fr-orig', { inputs: { a: 1 }, inputMode: RerunInputModeENUM.ORIGINAL })).resolves.toEqual({ flowRunId: 'fr-new' });

    expect(enqueue.enqueue).toHaveBeenCalledWith(expect.objectContaining({ inputs: { a: 1 } }));
    // The gate machinery (rehydrate, interface lookups) must not even run.
    expect(payloadOffload.inputsOf).not.toHaveBeenCalled();
    expect(flowVersionReadRepo.findOne).not.toHaveBeenCalled();
    expect(flowReadRepo.findOne).not.toHaveBeenCalled();
  });

  it('body.inputs bypasses FLOW_REQUIRES_INPUT even with empty stored inputs against a required-input flow', async () => {
    mockOriginal(buildOriginal({ inputs: {} }));
    enqueue.enqueue.mockResolvedValueOnce({ flowRunId: 'fr-new' });

    await expect(service.rerun('org-1', 'fr-orig', { inputs: { userName: 'bob' } })).resolves.toEqual({ flowRunId: 'fr-new' });

    expect(enqueue.enqueue).toHaveBeenCalledWith(expect.objectContaining({ inputs: { userName: 'bob' } }));
    // No FLOW_REQUIRES_INPUT gate check should run — the flow-interface lookups never fire.
    expect(flowReadRepo.findOne).not.toHaveBeenCalled();
    expect(flowVersionReadRepo.findOne).not.toHaveBeenCalled();
  });

  it('body.inputs still respects version-mode gates (ORIGINAL_VERSION_UNAVAILABLE unchanged)', async () => {
    mockOriginal(buildOriginal({ inputs: {}, flowVersionId: null }));

    await expect(service.rerun('org-1', 'fr-orig', { inputs: { a: 1 }, versionMode: RerunVersionModeENUM.ORIGINAL })).rejects.toMatchObject({ status: 409, response: { code: 'ORIGINAL_VERSION_UNAVAILABLE' } });
    expect(enqueue.enqueue).not.toHaveBeenCalled();
  });

  // ── FIX 2 (rerunux-task-3 round 2, owner decision): the service derives the
  // vertex-keyed unwrap id from the ORIGINAL run's flowSnapshot via the same
  // findFlowInputTriggerVertexId helper enqueue() uses, and passes it through to
  // hasStoredInputs so the default-resolution / NO_ORIGINAL_INPUTS gate is
  // graph-aware rather than shape-guessing. ─────────────────────────────────
  const flowInputTriggerGraph = { nodes: [{ id: 'trig-1', type: 'component', data: { componentId: 'generic.flow_input_trigger' } }], edges: [] };

  it('treats an empty vertex-keyed wrapper (matching the real trigger vertex id) as NO_ORIGINAL_INPUTS', async () => {
    mockOriginal(buildOriginal({ inputs: { 'trig-1': {} }, flowSnapshot: flowInputTriggerGraph }));

    await expect(service.rerun('org-1', 'fr-orig', { inputMode: RerunInputModeENUM.ORIGINAL })).rejects.toMatchObject({ status: 400, response: { code: 'NO_ORIGINAL_INPUTS' } });
    expect(enqueue.enqueue).not.toHaveBeenCalled();
  });

  it('does NOT unwrap a single-key payload whose key is not the real trigger vertex id (graph-blind guard regression)', async () => {
    // Structurally identical to the vertex-keyed wrapper `{ trig-1: {} }`, but the
    // key here ('event') is not this flow's trigger vertex id — must be treated as
    // real stored input (defaults to ORIGINAL, replays as-is), not misread as empty.
    mockOriginal(buildOriginal({ inputs: { event: {} }, flowSnapshot: flowInputTriggerGraph }));
    enqueue.enqueue.mockResolvedValueOnce({ flowRunId: 'fr-new' });

    await service.rerun('org-1', 'fr-orig', {});

    expect(enqueue.enqueue).toHaveBeenCalledWith(expect.objectContaining({ inputs: { event: {} } }));
  });

  // ── versionMode ─────────────────────────────────────────────────────
  it('defaults versionMode to CURRENT (no versionSource passed to enqueue)', async () => {
    mockOriginal(buildOriginal({ inputs: {} }));
    flowReadRepo.findOne.mockResolvedValueOnce({ flowId: 'flow-1', publishedVersionId: null } as unknown as Flow);
    enqueue.enqueue.mockResolvedValueOnce({ flowRunId: 'fr-new' });

    await service.rerun('org-1', 'fr-orig', {});

    expect(enqueue.enqueue).toHaveBeenCalledWith(expect.objectContaining({ versionSource: undefined }));
  });

  it('versionMode=ORIGINAL passes versionSource with the original flowVersionId + flowSnapshot', async () => {
    const original = buildOriginal({ flowVersionId: 'fv-orig', flowSnapshot: { nodes: [{ id: 'n1' }], edges: [] } });
    mockOriginal(original);
    enqueue.enqueue.mockResolvedValueOnce({ flowRunId: 'fr-new' });

    await service.rerun('org-1', 'fr-orig', { versionMode: RerunVersionModeENUM.ORIGINAL });

    expect(enqueue.enqueue).toHaveBeenCalledWith(expect.objectContaining({ versionSource: { flowVersionId: 'fv-orig', snapshot: { nodes: [{ id: 'n1' }], edges: [] } } }));
  });

  it('versionMode=ORIGINAL throws ConflictException ORIGINAL_VERSION_UNAVAILABLE when flowVersionId is null', async () => {
    mockOriginal(buildOriginal({ flowVersionId: null }));
    await expect(service.rerun('org-1', 'fr-orig', { versionMode: RerunVersionModeENUM.ORIGINAL })).rejects.toMatchObject({ status: 409, response: { code: 'ORIGINAL_VERSION_UNAVAILABLE' } });
    expect(enqueue.enqueue).not.toHaveBeenCalled();
  });

  it('versionMode=ORIGINAL throws ConflictException ORIGINAL_VERSION_UNAVAILABLE when flowSnapshot is missing', async () => {
    mockOriginal(buildOriginal({ flowSnapshot: null }));
    await expect(service.rerun('org-1', 'fr-orig', { versionMode: RerunVersionModeENUM.ORIGINAL })).rejects.toMatchObject({ status: 409, response: { code: 'ORIGINAL_VERSION_UNAVAILABLE' } });
    expect(enqueue.enqueue).not.toHaveBeenCalled();
  });

  // ── Knob carry-over ─────────────────────────────────────────────────
  it('carries timeoutSeconds/priorityTier/autoRetry/maxRetries from the original run to enqueue', async () => {
    mockOriginal(buildOriginal({ timeoutSeconds: 300, priorityTier: RunPriorityTierENUM.LOW, autoRetry: false, maxRetries: 7 }));
    enqueue.enqueue.mockResolvedValueOnce({ flowRunId: 'fr-new' });

    await service.rerun('org-1', 'fr-orig', {});

    expect(enqueue.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        timeoutSeconds: 300,
        priorityTier: RunPriorityTierENUM.LOW,
        autoRetry: false,
        maxRetries: 7,
      }),
    );
  });

  it.each([
    [true, false],
    [false, true],
  ])('options.autoRetry overrides the original run (%s becomes %s)', async (original, autoRetry) => {
    mockOriginal(buildOriginal({ autoRetry: original }));
    enqueue.enqueue.mockResolvedValueOnce({ flowRunId: 'fr-new' });

    await service.rerun('org-1', 'fr-orig', {}, undefined, { autoRetry });

    expect(enqueue.enqueue).toHaveBeenCalledWith(expect.objectContaining({ autoRetry }));
  });

  it('carries timeoutSeconds as undefined when the original has null timeoutSeconds', async () => {
    mockOriginal(buildOriginal({ timeoutSeconds: null }));
    enqueue.enqueue.mockResolvedValueOnce({ flowRunId: 'fr-new' });

    await service.rerun('org-1', 'fr-orig', {});

    expect(enqueue.enqueue).toHaveBeenCalledWith(expect.objectContaining({ timeoutSeconds: undefined }));
  });

  // ── Chain stamping (rootFlowRunId) ─────────────────────────────────
  it('stamps rootFlowRunId to the original flowRunId when the original starts a new chain (rootFlowRunId null)', async () => {
    mockOriginal(buildOriginal({ rootFlowRunId: null }));
    enqueue.enqueue.mockResolvedValueOnce({ flowRunId: 'fr-new' });

    await service.rerun('org-1', 'fr-orig', {});

    expect(enqueue.enqueue).toHaveBeenCalledWith(expect.objectContaining({ rootFlowRunId: 'fr-orig', parentFlowRunId: 'fr-orig' }));
  });

  it('carries the existing chain root when the original already has a rootFlowRunId', async () => {
    mockOriginal(buildOriginal({ rootFlowRunId: 'r0' }));
    enqueue.enqueue.mockResolvedValueOnce({ flowRunId: 'fr-new' });

    await service.rerun('org-1', 'fr-orig', {});

    expect(enqueue.enqueue).toHaveBeenCalledWith(expect.objectContaining({ rootFlowRunId: 'r0', parentFlowRunId: 'fr-orig' }));
  });

  // ── Trigger attribution ────────────────────────────────────────────
  it('always sets triggeredBy=MANUAL_RERUN and triggerId=null', async () => {
    mockOriginal(buildOriginal());
    enqueue.enqueue.mockResolvedValueOnce({ flowRunId: 'fr-new' });

    await service.rerun('org-1', 'fr-orig', {});

    expect(enqueue.enqueue).toHaveBeenCalledWith(expect.objectContaining({ triggeredBy: RunTriggerENUM.MANUAL_RERUN, triggerId: null }));
  });
});
