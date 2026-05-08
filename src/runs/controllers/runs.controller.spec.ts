import { Test, TestingModule } from '@nestjs/testing';
import { FlowRun, RunStatusENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RunsCancelService } from '../services/runsCancel.service';
import { RunsQueryService } from '../services/runsQuery.service';
import { RunsRerunService } from '../services/runsRerun.service';
import { RunsController } from './runs.controller';

describe('RunsController', () => {
  let controller: RunsController;
  const rerun = { rerun: jest.fn() };
  const cancel = { cancel: jest.fn() };
  const query = { get: jest.fn(), list: jest.fn() };

  beforeEach(async () => {
    rerun.rerun.mockReset();
    cancel.cancel.mockReset();
    query.get.mockReset();
    query.list.mockReset();

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [RunsController],
      providers: [
        { provide: RunsRerunService, useValue: rerun },
        { provide: RunsCancelService, useValue: cancel },
        { provide: RunsQueryService, useValue: query },
      ],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = moduleRef.get(RunsController);
  });

  it('POST /:flowRunId/rerun delegates to RunsRerunService with actorUserId from token', async () => {
    rerun.rerun.mockResolvedValueOnce({ flowRunId: 'fr-new' });
    const out = await controller.rerunRun('org-1', 'fr-orig', { inputs: { o: 1 } }, { sub: 'user-1' } as never);
    expect(rerun.rerun).toHaveBeenCalledWith('org-1', 'fr-orig', { inputs: { o: 1 } }, 'user-1');
    expect(out).toEqual({ flowRunId: 'fr-new' });
  });

  it('POST /:flowRunId/cancel delegates to RunsCancelService', async () => {
    cancel.cancel.mockResolvedValueOnce({ flowRunId: 'fr-1', status: RunStatusENUM.CANCELLED });
    const out = await controller.cancelRun('org-1', 'fr-1');
    expect(cancel.cancel).toHaveBeenCalledWith('org-1', 'fr-1');
    expect(out).toEqual({ flowRunId: 'fr-1', status: RunStatusENUM.CANCELLED });
  });

  it('GET /:flowRunId delegates to RunsQueryService.get', async () => {
    const row = {
      flowRunId: 'fr-1',
      status: RunStatusENUM.SUCCEEDED,
    } as FlowRun;
    query.get.mockResolvedValueOnce(row);
    const out = await controller.get('org-1', 'fr-1');
    expect(query.get).toHaveBeenCalledWith('org-1', 'fr-1');
    expect(out).toBe(row);
  });

  it('GET / delegates to RunsQueryService.list with the parsed query', async () => {
    query.list.mockResolvedValueOnce([]);
    await controller.list('org-1', {
      flowId: 'flow-1',
      status: RunStatusENUM.FAILED,
      exhausted: true,
    });
    expect(query.list).toHaveBeenCalledWith('org-1', {
      flowId: 'flow-1',
      status: RunStatusENUM.FAILED,
      exhausted: true,
    });
  });
});
