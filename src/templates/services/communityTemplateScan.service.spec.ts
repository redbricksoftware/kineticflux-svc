import { TemplateReviewStatusENUM } from '@kineticflux/shared-dto/enums/templateReviewStatus.enum';
import { CommunityTemplateScanService } from './communityTemplateScan.service.js';
import type { LlmScreenResult } from './communityTemplateLlmScreen.service.js';

/**
 * jest's `mock.calls` is typed `any[][]`, so reading the QB mock's recorded
 * `.set()` argument without a cast trips @typescript-eslint/no-unsafe-*
 * (same friction as assist-user-config.service.spec.ts / runsEnqueue.service.spec.ts).
 * Only the fields the assertions below touch are declared.
 */
interface SetCallShape {
  reviewStatus?: TemplateReviewStatusENUM;
  pendingReviewStatus?: TemplateReviewStatusENUM | null;
  approvedAt?: Date;
  scanVerdict?: { llm: string };
  nodes?: unknown;
  pendingNodes?: unknown;
}

function setArg(qb: { set: jest.Mock }): SetCallShape {
  // Cast the whole `calls` array (not the indexed result) — indexing into an
  // `any`-typed intermediate still trips no-unsafe-member-access even when the
  // final expression is cast.
  const calls = qb.set.mock.calls as unknown as SetCallShape[][];
  return calls[0][0];
}

// Explicit annotation — without it TS infers the default value's literal type
// ({ outcome: 'CLEAN'; findings: never[] }) for the parameter itself, rejecting
// every other-outcome call site (e.g. `{ outcome: 'FLAGGED', ... }`) at tsc time
// even though jest happily runs the (type-unchecked) test.
function makeSvc(row: Record<string, unknown>, screenResult: LlmScreenResult = { outcome: 'CLEAN', findings: [] }) {
  const qb = {
    comment: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    getOne: jest.fn().mockResolvedValue(row),
    update: jest.fn().mockReturnThis(),
    set: jest.fn().mockReturnThis(),
    execute: jest.fn().mockResolvedValue({ affected: 1 }),
  };
  const writeRepo = { createQueryBuilder: jest.fn().mockReturnValue(qb) };
  const screen = { screen: jest.fn().mockResolvedValue(screenResult) };
  const events = { sendMessage: jest.fn().mockResolvedValue(undefined) };
  const svc = new CommunityTemplateScanService(writeRepo as never, screen as never, events as never);
  return { svc, qb, screen, events };
}

const base = {
  templateId: 't1',
  organizationId: 'org1',
  name: 'T',
  description: null,
  nodes: [],
  edges: [],
  pendingNodes: null,
  pendingEdges: null,
  reviewStatus: TemplateReviewStatusENUM.SCANNING,
  pendingReviewStatus: null,
};

describe('CommunityTemplateScanService.scan', () => {
  it('clean initial scan → LIVE + approvedAt + scan_completed event', async () => {
    const { svc, qb, events } = makeSvc({ ...base });
    await svc.scan('t1');
    const set = setArg(qb);
    expect(set.reviewStatus).toBe(TemplateReviewStatusENUM.LIVE);
    expect(set.approvedAt).toBeInstanceOf(Date);
    expect(set.scanVerdict?.llm).toBe('CLEAN');
    expect(events.sendMessage).toHaveBeenCalledWith('template.scan_completed', expect.objectContaining({ templateId: 't1', clean: true }));
  });

  it('deterministic finding → PENDING_REVIEW even when LLM is clean', async () => {
    const { svc, qb } = makeSvc({
      ...base,
      nodes: [{ id: 'n1', data: { node: { template: { k: { value: 'https://u:p@x.com', _input_type: 'StrInput' } } } } }],
    });
    await svc.scan('t1');
    expect(setArg(qb).reviewStatus).toBe(TemplateReviewStatusENUM.PENDING_REVIEW);
  });

  it('LLM UNAVAILABLE → PENDING_REVIEW (never LIVE, fail-closed)', async () => {
    const { svc, qb } = makeSvc({ ...base }, { outcome: 'UNAVAILABLE', findings: [{ code: 'llm_unavailable', detail: 'x' }] });
    await svc.scan('t1');
    expect(setArg(qb).reviewStatus).toBe(TemplateReviewStatusENUM.PENDING_REVIEW);
  });

  it('pending-update clean scan → promotes pending graph, stays LIVE', async () => {
    const { svc, qb } = makeSvc({
      ...base,
      reviewStatus: TemplateReviewStatusENUM.LIVE,
      pendingReviewStatus: TemplateReviewStatusENUM.SCANNING,
      pendingNodes: [{ id: 'new' }],
      pendingEdges: [],
    });
    await svc.scan('t1');
    const set = setArg(qb);
    expect(set.nodes).toEqual([{ id: 'new' }]);
    expect(set.pendingNodes).toBeNull();
    expect(set.pendingReviewStatus).toBeNull();
  });

  it('pending-update flagged scan → pendingReviewStatus=PENDING_REVIEW, live graph untouched', async () => {
    const { svc, qb } = makeSvc(
      {
        ...base,
        reviewStatus: TemplateReviewStatusENUM.LIVE,
        pendingReviewStatus: TemplateReviewStatusENUM.SCANNING,
        pendingNodes: [{ id: 'new' }],
        pendingEdges: [],
      },
      { outcome: 'FLAGGED', findings: [{ code: 'llm_flag', detail: 'x' }] },
    );
    await svc.scan('t1');
    const set = setArg(qb);
    expect(set.pendingReviewStatus).toBe(TemplateReviewStatusENUM.PENDING_REVIEW);
    expect(set.nodes).toBeUndefined();
  });

  it('any internal throw → marks PENDING_REVIEW, never rethrows', async () => {
    const { svc, qb, screen } = makeSvc({ ...base });
    screen.screen.mockRejectedValue(new Error('kaboom'));
    await expect(svc.scan('t1')).resolves.toBeUndefined();
    expect(setArg(qb).reviewStatus).toBe(TemplateReviewStatusENUM.PENDING_REVIEW);
  });
});
