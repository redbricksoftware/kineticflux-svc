import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import { InternalRunOwnerController } from './internalRunOwner.controller.js';
import { InternalRunnerGuard } from '../../artifacts/guards/internal-runner.guard.js';

describe('InternalRunOwnerController', () => {
  let controller: InternalRunOwnerController;
  let runsRepo: { findOne: jest.Mock };

  const flowRunId = '33333333-3333-3333-3333-333333333333';
  const organizationId = '11111111-1111-1111-1111-111111111111';

  beforeEach(async () => {
    runsRepo = { findOne: jest.fn() };

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [InternalRunOwnerController],
      providers: [
        // Read replica: this is a pure read with no write-then-read consistency
        // concern (unlike the terminal controller, which must read the writer).
        { provide: getRepositoryToken(FlowRun, 'read'), useValue: runsRepo },
      ],
    })
      .overrideGuard(InternalRunnerGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = moduleRef.get(InternalRunOwnerController);
  });

  it('InternalRunnerGuard is applied via @UseGuards', () => {
    const guards: unknown = Reflect.getMetadata('__guards__', InternalRunOwnerController) ?? [];
    expect(guards).toContain(InternalRunnerGuard);
  });

  it('returns the organizationId of an existing run', async () => {
    runsRepo.findOne.mockResolvedValueOnce({ organizationId });
    await expect(controller.getOwner(flowRunId)).resolves.toEqual({ organizationId });
  });

  it('selects only organization_id, scoped by flowRunId', async () => {
    runsRepo.findOne.mockResolvedValueOnce({ organizationId });
    await controller.getOwner(flowRunId);
    expect(runsRepo.findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { flowRunId },
        select: { organizationId: true },
      }),
    );
  });

  it('404s when the run does not exist (no org leaked)', async () => {
    runsRepo.findOne.mockResolvedValueOnce(null);
    await expect(controller.getOwner(flowRunId)).rejects.toMatchObject({ status: 404 });
  });
});
