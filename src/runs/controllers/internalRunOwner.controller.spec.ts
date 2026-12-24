import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import { InternalRunOwnerController } from './internalRunOwner.controller.js';
import { SseGatewayInternalGuard } from '../../artifacts/guards/sse-gateway-internal.guard.js';

describe('InternalRunOwnerController', () => {
  let controller: InternalRunOwnerController;
  let runsRepo: { createQueryBuilder: jest.Mock; manager: { connection: object } };
  let runsPrimary: { createQueryBuilder: jest.Mock; manager: { connection: object } };
  let qb: { comment: jest.Mock; select: jest.Mock; where: jest.Mock; getOne: jest.Mock };
  let primaryQb: { comment: jest.Mock; select: jest.Mock; where: jest.Mock; getOne: jest.Mock };

  const flowRunId = '33333333-3333-3333-3333-333333333333';
  const organizationId = '11111111-1111-1111-1111-111111111111';

  beforeEach(async () => {
    // Chained QueryBuilder mock (createQueryBuilder().comment().select().where().getOne()) —
    // mirrors the shape TypeORM's real QueryBuilder exposes and the convention used by
    // run-artifacts-internal.controller.spec.ts for the same @cross-org PK-lookup pattern.
    qb = {
      comment: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      getOne: jest.fn(),
    };
    runsRepo = { createQueryBuilder: jest.fn().mockReturnValue(qb), manager: { connection: { name: 'read' } } };
    // RES-SVC-12r: the primary is consulted ONLY when the replica misses, so it
    // returns nothing by default and the existing cases are unaffected. Distinct
    // `manager.connection` values matter — findWithReplicaFallback skips the
    // fallback entirely when both repos share a connection.
    primaryQb = {
      comment: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(null),
    };
    runsPrimary = { createQueryBuilder: jest.fn().mockReturnValue(primaryQb), manager: { connection: { name: 'default' } } };

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [InternalRunOwnerController],
      providers: [
        // Read replica: this is a pure read with no write-then-read consistency
        // concern (unlike the terminal controller, which must read the writer).
        { provide: getRepositoryToken(FlowRun, 'read'), useValue: runsRepo },
        { provide: getRepositoryToken(FlowRun), useValue: runsPrimary },
      ],
    })
      .overrideGuard(SseGatewayInternalGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = moduleRef.get(InternalRunOwnerController);
  });

  it('SseGatewayInternalGuard is applied via @UseGuards', () => {
    const guards: unknown = Reflect.getMetadata('__guards__', InternalRunOwnerController) ?? [];
    expect(guards).toContain(SseGatewayInternalGuard);
  });

  it('returns the organizationId of an existing run', async () => {
    qb.getOne.mockResolvedValueOnce({ flowRunId, organizationId });
    await expect(controller.getOwner(flowRunId)).resolves.toEqual({ organizationId });
  });

  it('selects only flowRunId/organizationId, scoped by flowRunId', async () => {
    qb.getOne.mockResolvedValueOnce({ flowRunId, organizationId });
    await controller.getOwner(flowRunId);
    expect(qb.select).toHaveBeenCalledWith(['run.flowRunId', 'run.organizationId']);
    expect(qb.where).toHaveBeenCalledWith('run.flowRunId = :flowRunId', { flowRunId });
  });

  it('carries the @cross-org marker so the query passes the dev/CI MissingOrgFilterGuard', async () => {
    // installMissingOrgFilterGuard (missing-org-filter.guard.ts) throws
    // MissingOrgFilterError for any SELECT on flow_runs lacking either an
    // organizationId predicate or this marker. This is the by-design escape
    // hatch — regression-proved for real by internalRunOwner.int-spec.ts.
    qb.getOne.mockResolvedValueOnce({ flowRunId, organizationId });
    await controller.getOwner(flowRunId);
    expect(qb.comment).toHaveBeenCalledWith(expect.stringContaining('@cross-org:'));
  });

  it('404s when the run does not exist (no org leaked)', async () => {
    qb.getOne.mockResolvedValueOnce(null);
    await expect(controller.getOwner(flowRunId)).rejects.toMatchObject({ status: 404 });
  });

  it('RES-SVC-12r: a replica miss falls back to the primary instead of 404ing a live run', async () => {
    // The browser opens its EventSource the instant the run row is created, so
    // this gate is one of the most lag-exposed lookups in the service — and a
    // spurious 404 reads to the sse-gateway as "unknown run", i.e. a denial.
    qb.getOne.mockResolvedValueOnce(null);
    primaryQb.getOne.mockResolvedValueOnce({ flowRunId, organizationId });

    await expect(controller.getOwner(flowRunId)).resolves.toEqual({ organizationId });
  });
});
