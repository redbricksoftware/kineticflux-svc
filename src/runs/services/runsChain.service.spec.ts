import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { FlowRun, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { RunsChainService } from './runsChain.service.js';

describe('RunsChainService', () => {
  let service: RunsChainService;
  let runsReadRepo: jest.Mocked<Pick<Repository<FlowRun>, 'findOne' | 'find'>>;

  beforeEach(async () => {
    runsReadRepo = { findOne: jest.fn(), find: jest.fn() };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [RunsChainService, { provide: getRepositoryToken(FlowRun, 'read'), useValue: runsReadRepo }],
    }).compile();

    service = moduleRef.get(RunsChainService);
  });

  const enqueuedAt = (offsetMs: number) => new Date(1_700_000_000_000 + offsetMs);

  it('returns [root, child1, child2] ordered by enqueuedAt ASC, regardless of which member id was passed', async () => {
    const members = [
      { flowRunId: 'r', status: RunStatusENUM.SUCCEEDED, enqueuedAt: enqueuedAt(0), finishedAt: enqueuedAt(10), triggeredBy: RunTriggerENUM.MANUAL_UI, parentFlowRunId: null, rootFlowRunId: null },
      { flowRunId: 'c1', status: RunStatusENUM.FAILED, enqueuedAt: enqueuedAt(100), finishedAt: enqueuedAt(110), triggeredBy: RunTriggerENUM.MANUAL_RERUN, parentFlowRunId: 'r', rootFlowRunId: 'r' },
      { flowRunId: 'c2', status: RunStatusENUM.SUCCEEDED, enqueuedAt: enqueuedAt(200), finishedAt: enqueuedAt(210), triggeredBy: RunTriggerENUM.MANUAL_RERUN, parentFlowRunId: 'c1', rootFlowRunId: 'r' },
    ];

    // Query from the middle member (c1) — root resolves via c1.rootFlowRunId.
    runsReadRepo.findOne.mockResolvedValueOnce({ flowRunId: 'c1', rootFlowRunId: 'r', parentFlowRunId: 'r' } as FlowRun);
    runsReadRepo.find.mockResolvedValueOnce(members as unknown as FlowRun[]);

    const chain = await service.getChain('org-1', 'c1');

    expect(chain.map((e) => e.flowRunId)).toEqual(['r', 'c1', 'c2']);
    expect(runsReadRepo.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: [
          { organizationId: 'org-1', flowRunId: 'r' },
          { organizationId: 'org-1', rootFlowRunId: 'r' },
        ],
        // Two-key sort: enqueuedAt ASC primary, flowRunId ASC as a deterministic
        // tiebreak. Postgres timestamptz has microsecond resolution, so two rows
        // enqueued within the same tick sort nondeterministically on enqueuedAt
        // alone; flowRunId is uuidv7 (time-ordered), so this tiebreak is
        // semantically correct rather than an arbitrary secondary key.
        order: { enqueuedAt: 'ASC', flowRunId: 'ASC' },
      }),
    );
  });

  it('resolves the same chain whether queried by the root id or a child id', async () => {
    const members = [
      { flowRunId: 'r', status: RunStatusENUM.SUCCEEDED, enqueuedAt: enqueuedAt(0), finishedAt: enqueuedAt(10), triggeredBy: RunTriggerENUM.MANUAL_UI, parentFlowRunId: null, rootFlowRunId: null },
      { flowRunId: 'c1', status: RunStatusENUM.FAILED, enqueuedAt: enqueuedAt(100), finishedAt: enqueuedAt(110), triggeredBy: RunTriggerENUM.MANUAL_RERUN, parentFlowRunId: 'r', rootFlowRunId: 'r' },
    ];
    runsReadRepo.findOne.mockResolvedValueOnce({ flowRunId: 'r', rootFlowRunId: null, parentFlowRunId: null } as FlowRun);
    runsReadRepo.find.mockResolvedValueOnce(members as unknown as FlowRun[]);

    const chain = await service.getChain('org-1', 'r');

    expect(chain.map((e) => e.flowRunId)).toEqual(['r', 'c1']);
  });

  it('legacy fallback: parentFlowRunId set but rootFlowRunId null -> [parent, run]', async () => {
    // self is a pre-rootFlowRunId rerun: only parentFlowRunId is stamped.
    runsReadRepo.findOne.mockResolvedValueOnce({ flowRunId: 'child', rootFlowRunId: null, parentFlowRunId: 'parent' } as FlowRun);
    // root resolves to self.flowRunId (no rootFlowRunId) -> members query only finds itself.
    runsReadRepo.find.mockResolvedValueOnce([
      { flowRunId: 'child', status: RunStatusENUM.FAILED, enqueuedAt: enqueuedAt(100), finishedAt: enqueuedAt(110), triggeredBy: RunTriggerENUM.MANUAL_RERUN, parentFlowRunId: 'parent', rootFlowRunId: null },
    ] as unknown as FlowRun[]);
    runsReadRepo.findOne.mockResolvedValueOnce({ flowRunId: 'parent', status: RunStatusENUM.SUCCEEDED, enqueuedAt: enqueuedAt(0), finishedAt: enqueuedAt(10), triggeredBy: RunTriggerENUM.MANUAL_UI } as FlowRun);

    const chain = await service.getChain('org-1', 'child');

    expect(chain.map((e) => e.flowRunId)).toEqual(['parent', 'child']);
  });

  it('chainless run returns [self]', async () => {
    runsReadRepo.findOne.mockResolvedValueOnce({ flowRunId: 'solo', rootFlowRunId: null, parentFlowRunId: null } as FlowRun);
    runsReadRepo.find.mockResolvedValueOnce([
      { flowRunId: 'solo', status: RunStatusENUM.SUCCEEDED, enqueuedAt: enqueuedAt(0), finishedAt: enqueuedAt(10), triggeredBy: RunTriggerENUM.MANUAL_UI, parentFlowRunId: null, rootFlowRunId: null },
    ] as unknown as FlowRun[]);

    const chain = await service.getChain('org-1', 'solo');

    expect(chain.map((e) => e.flowRunId)).toEqual(['solo']);
  });

  it('throws NotFoundException for a foreign-org id', async () => {
    runsReadRepo.findOne.mockResolvedValueOnce(null);

    await expect(service.getChain('org-1', 'not-mine')).rejects.toThrow(NotFoundException);
  });
});
