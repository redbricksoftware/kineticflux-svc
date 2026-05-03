import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { FlowRun, RunStatusENUM } from '@integrationbuilder/shared-dto';
import { Repository, SelectQueryBuilder } from 'typeorm';
import { RunsQueryService } from './runsQuery.service';

describe('RunsQueryService', () => {
  let service: RunsQueryService;
  let runsReadRepo: jest.Mocked<
    Pick<Repository<FlowRun>, 'findOne' | 'createQueryBuilder'>
  >;

  beforeEach(async () => {
    runsReadRepo = { findOne: jest.fn(), createQueryBuilder: jest.fn() };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        RunsQueryService,
        {
          provide: getRepositoryToken(FlowRun, 'read'),
          useValue: runsReadRepo,
        },
      ],
    }).compile();

    service = moduleRef.get(RunsQueryService);
  });

  it('get() org-scopes the lookup', async () => {
    runsReadRepo.findOne.mockResolvedValueOnce({
      flowRunId: 'fr-1',
    } as FlowRun);
    const out = await service.get('org-1', 'fr-1');
    expect(runsReadRepo.findOne).toHaveBeenCalledWith({
      where: { flowRunId: 'fr-1', organizationId: 'org-1' },
    });
    expect(out.flowRunId).toBe('fr-1');
  });

  it('get() throws NotFound when the row is in a different org', async () => {
    runsReadRepo.findOne.mockResolvedValueOnce(null);
    await expect(service.get('org-x', 'fr-1')).rejects.toThrow(
      NotFoundException,
    );
  });

  it('list() applies flowId, status, exhausted, limit, offset', async () => {
    const qb: jest.Mocked<Partial<SelectQueryBuilder<FlowRun>>> = {
      andWhere: jest.fn().mockReturnThis() as never,
      orderBy: jest.fn().mockReturnThis() as never,
      take: jest.fn().mockReturnThis() as never,
      skip: jest.fn().mockReturnThis() as never,
      getMany: jest.fn().mockResolvedValue([]),
    };
    runsReadRepo.createQueryBuilder.mockReturnValueOnce(
      qb as unknown as SelectQueryBuilder<FlowRun>,
    );

    await service.list('org-1', {
      flowId: 'flow-1',
      status: RunStatusENUM.FAILED,
      exhausted: true,
      limit: 25,
      offset: 50,
    });

    // Order-of-andWhere matters less than that all the conditions made it on.
    const calls = (qb.andWhere as jest.Mock).mock.calls.map(
      (c: unknown[]) => c[0],
    );
    expect(calls).toContain('run.organizationId = :orgId');
    expect(calls).toContain('run.flowId = :flowId');
    expect(calls).toContain('run.status = :status');
    expect(calls).toContain('run.attempt >= run.maxRetries');
    expect(qb.take).toHaveBeenCalledWith(25);
    expect(qb.skip).toHaveBeenCalledWith(50);
  });

  it('list() defaults limit to 50 when omitted', async () => {
    const qb: jest.Mocked<Partial<SelectQueryBuilder<FlowRun>>> = {
      andWhere: jest.fn().mockReturnThis() as never,
      orderBy: jest.fn().mockReturnThis() as never,
      take: jest.fn().mockReturnThis() as never,
      skip: jest.fn().mockReturnThis() as never,
      getMany: jest.fn().mockResolvedValue([]),
    };
    runsReadRepo.createQueryBuilder.mockReturnValueOnce(
      qb as unknown as SelectQueryBuilder<FlowRun>,
    );

    await service.list('org-1', {});
    expect(qb.take).toHaveBeenCalledWith(50);
    expect(qb.skip).toHaveBeenCalledWith(0);
  });

  it('list() ignores exhausted=true when status is not FAILED', async () => {
    const qb: jest.Mocked<Partial<SelectQueryBuilder<FlowRun>>> = {
      andWhere: jest.fn().mockReturnThis() as never,
      orderBy: jest.fn().mockReturnThis() as never,
      take: jest.fn().mockReturnThis() as never,
      skip: jest.fn().mockReturnThis() as never,
      getMany: jest.fn().mockResolvedValue([]),
    };
    runsReadRepo.createQueryBuilder.mockReturnValueOnce(
      qb as unknown as SelectQueryBuilder<FlowRun>,
    );

    await service.list('org-1', {
      status: RunStatusENUM.SUCCEEDED,
      exhausted: true,
    });
    const calls = (qb.andWhere as jest.Mock).mock.calls.map(
      (c: unknown[]) => c[0],
    );
    expect(calls).not.toContain('run.attempt >= run.maxRetries');
  });
});
