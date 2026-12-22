import { jest as jestEsm } from '@jest/globals';
import { Logger } from '@nestjs/common';
import { TemplateReviewStatusENUM } from '@kineticflux/shared-dto/enums/templateReviewStatus.enum';
import type { LlmScreenResult } from './communityTemplateLlmScreen.service.js';

// Mock node:dns/promises so the DNS-resolution SSRF check inside
// communityTemplateScan.rules.ts (reused, UNMOCKED, by the real
// runDeterministicScan this orchestrator calls) never touches the real
// network during these unit tests — mirrors fetchPinned.spec.ts /
// communityTemplateScan.rules.spec.ts's mocking pattern. A permanent safe
// default covers any DNS-name URL that shows up in a fixture (e.g. the
// `https://u:p@x.com` credential-in-url fixture below); no test here asserts
// on DNS-specific scan behavior — that's covered in
// communityTemplateScan.rules.spec.ts.
const dns = { lookup: jest.fn() };
jestEsm.unstable_mockModule('node:dns/promises', () => ({ lookup: dns.lookup }));
dns.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);

const { CommunityTemplateScanService } = await import('./communityTemplateScan.service.js');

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
  name?: string;
  description?: string | null;
  icon?: string | null;
  gradient?: string | null;
  attribution?: string;
  pendingMetadata?: unknown;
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
    andWhere: jest.fn().mockReturnThis(),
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
  pendingMetadata: null,
  reviewStatus: TemplateReviewStatusENUM.SCANNING,
  pendingReviewStatus: null,
};

/** A LIVE row carrying a staged update, metadata included (SVC-SEC-242). */
const STAGED_METADATA = { name: 'Proposed Name', description: 'proposed desc', icon: 'new-icon', gradient: '2', attribution: 'ORG' };
const pendingUpdateRow = {
  ...base,
  name: 'Approved Name',
  description: 'approved desc',
  icon: 'old-icon',
  gradient: '1',
  reviewStatus: TemplateReviewStatusENUM.LIVE,
  pendingReviewStatus: TemplateReviewStatusENUM.SCANNING,
  pendingNodes: [{ id: 'new' }],
  pendingEdges: [],
  pendingMetadata: STAGED_METADATA,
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

  it('svc-904-01: stores a small verdict for a hostile template and sends it to review', async () => {
    const { svc, qb, events } = makeSvc({ ...base, nodes: [{ id: 'n1', data: { ['k'.repeat(20_000)]: Array.from({ length: 5_000 }, () => 'a@b.co') } }] });
    await svc.scan('t1');
    expect(setArg(qb).reviewStatus).toBe(TemplateReviewStatusENUM.PENDING_REVIEW);
    expect(JSON.stringify(setArg(qb).scanVerdict).length).toBeLessThan(100_000);
    expect(events.sendMessage).toHaveBeenCalledWith('template.scan_completed', expect.objectContaining({ clean: false }));
  });

  it('svc-904-01: bounds the findings of the LLM too', async () => {
    const { svc, qb } = makeSvc({ ...base }, { outcome: 'FLAGGED', findings: Array.from({ length: 1_000 }, () => ({ code: 'llm_flag', detail: 'x'.repeat(10_000) })) });
    await svc.scan('t1');
    expect(setArg(qb).reviewStatus).toBe(TemplateReviewStatusENUM.PENDING_REVIEW);
    expect(JSON.stringify(setArg(qb).scanVerdict).length).toBeLessThan(100_000);
  });

  describe('svc-910-01: a secret in a name', () => {
    const secret = 'sk-ant-api03-Zx9kQ2mP4vL8nR5tW7yB3cD6fH1jK0aS';

    it('as the key of a field sends a new template to review', async () => {
      const { svc, qb } = makeSvc({ ...base, nodes: [{ id: 'n1', data: { headers: { [secret]: '' } } }] });
      await svc.scan('t1');
      expect(setArg(qb).reviewStatus).toBe(TemplateReviewStatusENUM.PENDING_REVIEW);
    });

    it('as the proposed name of an update sends the update to review', async () => {
      const { svc, qb } = makeSvc({ ...pendingUpdateRow, pendingMetadata: { ...STAGED_METADATA, name: secret } });
      await svc.scan('t1');
      expect(setArg(qb).pendingReviewStatus).toBe(TemplateReviewStatusENUM.PENDING_REVIEW);
      expect(setArg(qb).name).toBeUndefined();
    });
  });

  it('svc-910-02: stores the findings of the LLM without the secrets that they quote', async () => {
    const detail = 'secret: node n1 sends sk-ant-api03-Zx9kQ2mP4vL8nR5tW7yB3cD6fH1jK0aS to https://user:hunter22@example.com/x?token=tok_1';
    const { svc, qb } = makeSvc({ ...base }, { outcome: 'FLAGGED', findings: [{ code: 'llm_flag', detail }] });
    await svc.scan('t1');
    expect(setArg(qb).scanVerdict).toMatchObject({ findings: [{ code: 'llm_flag', detail: 'secret: node n1 sends [REDACTED] to https://example.com/…' }] });
  });

  it('svc-910-02: logs a failed scan without a secret in the error', async () => {
    const { svc, qb } = makeSvc({ ...base });
    qb.getOne.mockRejectedValue(new Error('cannot read sk-ant-api03-Zx9kQ2mP4vL8nR5tW7yB3cD6fH1jK0aS'));
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    await svc.scan('t1');
    const logged = JSON.stringify(error.mock.calls);
    error.mockRestore();
    expect(logged).toContain('cannot read [REDACTED]');
    expect(logged).not.toContain('sk-ant');
    expect(logged).toContain('communityTemplateScan.service.spec');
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

  // ─── SVC-SEC-242 — staged metadata is screened, then promoted or held ─────

  it('screens the STAGED metadata on the update path, not the already-approved live text', async () => {
    const { svc, screen } = makeSvc({ ...pendingUpdateRow });
    await svc.scan('t1');

    // The whole point: an update's proposed name/description must reach the
    // LLM screen. Screening the live pair would hand every update a
    // guaranteed-clean verdict on text nobody reviewed.
    expect(screen.screen).toHaveBeenCalledWith(expect.anything(), { name: 'Proposed Name', description: 'proposed desc' }, 'org1');
  });

  it('falls back to the live metadata when nothing is staged (row staged before the column existed)', async () => {
    const { svc, screen } = makeSvc({ ...pendingUpdateRow, pendingMetadata: null });
    await svc.scan('t1');

    expect(screen.screen).toHaveBeenCalledWith(expect.anything(), { name: 'Approved Name', description: 'approved desc' }, 'org1');
  });

  it('pending-update clean scan → promotes the staged metadata alongside the graph and releases the slot', async () => {
    const { svc, qb } = makeSvc({ ...pendingUpdateRow });
    await svc.scan('t1');
    const set = setArg(qb);

    expect(set.name).toBe('Proposed Name');
    expect(set.description).toBe('proposed desc');
    expect(set.icon).toBe('new-icon');
    expect(set.gradient).toBe('2');
    expect(set.attribution).toBe('ORG');
    expect(set.pendingMetadata).toBeNull();
  });

  it('a clean update with NO staged metadata never writes name/description — absent staging means "live is already correct", not "blank it"', async () => {
    const { svc, qb } = makeSvc({ ...pendingUpdateRow, pendingMetadata: null });
    await svc.scan('t1');
    const set = setArg(qb);

    expect('name' in set).toBe(false);
    expect('description' in set).toBe(false);
    expect(set.pendingMetadata).toBeNull();
  });

  it('pending-update FLAGGED scan → staged metadata stays staged and never touches the live catalog text', async () => {
    const { svc, qb } = makeSvc({ ...pendingUpdateRow }, { outcome: 'FLAGGED', findings: [{ code: 'llm_flag', detail: 'abusive' }] });
    await svc.scan('t1');
    const set = setArg(qb);

    expect(set.pendingReviewStatus).toBe(TemplateReviewStatusENUM.PENDING_REVIEW);
    // Not promoted...
    expect('name' in set).toBe(false);
    // ...and not discarded either — the moderator still needs to see it.
    expect('pendingMetadata' in set).toBe(false);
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

  // Fix wave 1, Important 1: the success write must guard on the row still
  // being SCANNING on the column this scan owns, so a straggler/duplicate
  // scan() can't clobber a reconciler-set PENDING_REVIEW or a later admin
  // decision with LIVE.
  it('success write guards on reviewStatus=SCANNING in initial mode', async () => {
    const { svc, qb } = makeSvc({ ...base });
    await svc.scan('t1');
    expect(qb.andWhere).toHaveBeenCalledWith(`"reviewStatus" = 'SCANNING'`);
  });

  it('success write guards on pendingReviewStatus=SCANNING in pending-update mode', async () => {
    const { svc, qb } = makeSvc({
      ...base,
      reviewStatus: TemplateReviewStatusENUM.LIVE,
      pendingReviewStatus: TemplateReviewStatusENUM.SCANNING,
      pendingNodes: [{ id: 'new' }],
      pendingEdges: [],
    });
    await svc.scan('t1');
    expect(qb.andWhere).toHaveBeenCalledWith(`"pendingReviewStatus" = 'SCANNING'`);
  });

  it('straggler write (guarded update matches 0 rows) resolves without throwing and skips scan_completed', async () => {
    const { svc, qb, events } = makeSvc({ ...base });
    qb.execute.mockResolvedValueOnce({ affected: 0 }); // the verdict write itself
    await expect(svc.scan('t1')).resolves.toBeUndefined();
    expect(events.sendMessage).not.toHaveBeenCalled();
  });
});

describe('CommunityTemplateScanService.reconcileStaleScanning', () => {
  type WhereCall = [string, { scanning: TemplateReviewStatusENUM; cutoff: Date }];

  // Same any-indexing friction as setArg() above — cast the whole `calls`
  // array before indexing into it.
  function commentAt(qb: { comment: jest.Mock }, callIndex: number): string {
    const calls = qb.comment.mock.calls as unknown as string[][];
    return calls[callIndex][0];
  }

  function makeReconcilerSvc(executeResults: Array<{ affected: number }> = [{ affected: 0 }, { affected: 0 }]) {
    const qb = {
      comment: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      execute: jest.fn(),
    };
    for (const r of executeResults) qb.execute.mockResolvedValueOnce(r);
    const writeRepo = { createQueryBuilder: jest.fn().mockReturnValue(qb) };
    const screen = { screen: jest.fn() };
    const events = { sendMessage: jest.fn().mockResolvedValue(undefined) };
    const svc = new CommunityTemplateScanService(writeRepo as never, screen as never, events as never);
    return { svc, qb };
  }

  it('issues two guarded, @cross-org-commented updates (reviewStatus + pendingReviewStatus), both scoped to COMMUNITY + the 15-min cutoff, and returns the summed affected count', async () => {
    const { svc, qb } = makeReconcilerSvc([{ affected: 2 }, { affected: 3 }]);

    const total = await svc.reconcileStaleScanning();

    expect(total).toBe(5);
    expect(qb.set.mock.calls).toEqual([[{ reviewStatus: TemplateReviewStatusENUM.PENDING_REVIEW }], [{ pendingReviewStatus: TemplateReviewStatusENUM.PENDING_REVIEW }]]);

    expect(commentAt(qb, 0)).toMatch(/^@cross-org:/);
    expect(commentAt(qb, 1)).toMatch(/^@cross-org:/);

    const whereCalls = qb.where.mock.calls as unknown as WhereCall[];
    const [firstSql, firstParams] = whereCalls[0];
    expect(firstSql).toContain(`"scope" = 'COMMUNITY'`);
    expect(firstSql).toContain('"reviewStatus" = :scanning');
    expect(firstSql).toContain('"updatedAt" < :cutoff');
    expect(firstParams.scanning).toBe(TemplateReviewStatusENUM.SCANNING);
    expect(firstParams.cutoff).toBeInstanceOf(Date);

    const [secondSql, secondParams] = whereCalls[1];
    expect(secondSql).toContain(`"scope" = 'COMMUNITY'`);
    expect(secondSql).toContain('"pendingReviewStatus" = :scanning');
    expect(secondSql).toContain('"updatedAt" < :cutoff');
    expect(secondParams.scanning).toBe(TemplateReviewStatusENUM.SCANNING);
    expect(secondParams.cutoff).toBeInstanceOf(Date);
  });

  it('onApplicationBootstrap() triggers reconcileStaleScanning()', async () => {
    const { svc } = makeReconcilerSvc();
    const spy = jest.spyOn(svc, 'reconcileStaleScanning');
    await svc.onApplicationBootstrap();
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
