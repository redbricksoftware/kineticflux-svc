import { Test, TestingModule } from '@nestjs/testing';
import { FlowRun, RunTriggerENUM } from '@integrationbuilder/shared-dto';
import type { VertexRunResult } from '@integrationbuilder/runner';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { RunsEnqueueService } from '../services/runsEnqueue.service';
import { VertexRunService } from '../services/vertexRun.service';
import { FlowExecutionController } from './flowExecution.controller';

describe('FlowExecutionController', () => {
  let controller: FlowExecutionController;
  const enqueue = { enqueue: jest.fn() };
  const vertex = { runVertex: jest.fn() };

  beforeEach(async () => {
    enqueue.enqueue.mockReset();
    vertex.runVertex.mockReset();

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [FlowExecutionController],
      providers: [
        { provide: RunsEnqueueService, useValue: enqueue },
        { provide: VertexRunService, useValue: vertex },
      ],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = moduleRef.get(FlowExecutionController);
  });

  it('POST /runs delegates to RunsEnqueueService with API trigger by default', async () => {
    enqueue.enqueue.mockResolvedValueOnce({ flowRunId: 'fr-1' });
    const out = await controller.runFlow(
      'org-1',
      'flow-1',
      { inputs: { hello: 'world' } },
      { sub: 'user-1' } as never,
    );
    expect(enqueue.enqueue).toHaveBeenCalledWith({
      organizationId: 'org-1',
      flowId: 'flow-1',
      actorUserId: 'user-1',
      triggeredBy: RunTriggerENUM.API,
      inputs: { hello: 'world' },
      timeoutSeconds: undefined,
      maxRetries: undefined,
    });
    expect(out).toEqual({ flowRunId: 'fr-1' });
  });

  it('POST /runs honors triggeredBy override from body', async () => {
    enqueue.enqueue.mockResolvedValueOnce({ flowRunId: 'fr-2' });
    await controller.runFlow(
      'org-1',
      'flow-1',
      { triggeredBy: RunTriggerENUM.MANUAL_UI },
      { sub: 'user-1' } as never,
    );
    expect(enqueue.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ triggeredBy: RunTriggerENUM.MANUAL_UI }),
    );
  });

  it('POST /vertices/:vertexId/runs delegates to VertexRunService', async () => {
    const result: VertexRunResult = { vertexId: 'v1', output: { value: 'hi' } };
    vertex.runVertex.mockResolvedValueOnce(result);
    const out = await controller.runVertex(
      'org-1',
      'flow-1',
      'v1',
      { inputs: { value: 'hi' } },
      { sub: 'user-2' } as never,
    );
    expect(vertex.runVertex).toHaveBeenCalledWith(
      'org-1',
      'flow-1',
      'v1',
      { value: 'hi' },
      'user-2',
    );
    expect(out).toBe(result);
  });
});
