import { Test, TestingModule } from '@nestjs/testing';
import { GUARDS_METADATA } from '@nestjs/common/constants.js';
import { RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import type { VertexRunResponse } from '../services/vertexRun.service.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { OrgRunRateLimitGuard } from '../guards/org-run-rate-limit.guard.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { RunsEnqueueService } from '../services/runsEnqueue.service.js';
import { VertexRunService } from '../services/vertexRun.service.js';
import { FlowExecutionController } from './flowExecution.controller.js';
import { BudgetExceededException } from '../../budget/exceptions/budgetExceeded.exception.js';
import { TokenBudgetBlockerENUM } from '@kineticflux/shared-dto/enums/tokenBudgetBlocker.enum';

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
      .overrideGuard(OrgRunRateLimitGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = moduleRef.get(FlowExecutionController);
  });

  it('POST /runs delegates to RunsEnqueueService with API trigger by default', async () => {
    enqueue.enqueue.mockResolvedValueOnce({ flowRunId: 'fr-1' });
    const out = await controller.runFlow('org-1', 'flow-1', { inputs: { hello: 'world' } }, { sub: 'user-1' } as unknown as RequestUser);
    expect(enqueue.enqueue).toHaveBeenCalledWith({
      organizationId: 'org-1',
      flowId: 'flow-1',
      actorUserId: 'user-1',
      triggeredBy: RunTriggerENUM.API,
      triggerId: null,
      inputs: { hello: 'world' },
      timeoutSeconds: undefined,
      maxRetries: undefined,
      mode: undefined,
    });
    expect(out).toEqual({ flowRunId: 'fr-1' });
  });

  it('POST /runs honors triggeredBy override from body', async () => {
    enqueue.enqueue.mockResolvedValueOnce({ flowRunId: 'fr-2' });
    await controller.runFlow('org-1', 'flow-1', { triggeredBy: RunTriggerENUM.MANUAL_UI }, { sub: 'user-1' } as unknown as RequestUser);
    expect(enqueue.enqueue).toHaveBeenCalledWith(expect.objectContaining({ triggeredBy: RunTriggerENUM.MANUAL_UI }));
  });

  it('propagates BudgetExceededException (422) from RunsEnqueueService with correct body shape', async () => {
    const exception = new BudgetExceededException({
      code: 'BUDGET_EXCEEDED',
      blockedBy: TokenBudgetBlockerENUM.MONTH,
      remaining: { day: null, week: null, month: '0', year: '50000' },
      cap: { day: null, week: null, month: '10000', year: '120000' },
      currency: 'USD',
      message: 'Monthly budget cap reached',
    });
    enqueue.enqueue.mockRejectedValueOnce(exception);

    await expect(controller.runFlow('org-1', 'flow-1', {}, { sub: 'user-1' } as unknown as RequestUser)).rejects.toThrow(BudgetExceededException);

    const caughtException = exception.getResponse() as Record<string, unknown>;
    expect(caughtException.statusCode).toBe(422);
    expect(caughtException.code).toBe('BUDGET_EXCEEDED');
    expect(caughtException.blockedBy).toBe(TokenBudgetBlockerENUM.MONTH);
  });

  it('POST /vertices/:vertexId/runs delegates to VertexRunService', async () => {
    const result: VertexRunResponse = { vertexId: 'v1', flowRunId: '6f2c7e1a-7b1d-4e1d-9f2e-2a8b1c4d6e10', status: RunStatusENUM.SUCCEEDED, output: { value: 'hi' }, error: null };
    vertex.runVertex.mockResolvedValueOnce(result);
    const out = await controller.runVertex('org-1', 'flow-1', 'v1', { inputs: { value: 'hi' } }, { sub: 'user-2' } as unknown as RequestUser);
    expect(vertex.runVertex).toHaveBeenCalledWith('org-1', 'flow-1', 'v1', { value: 'hi' }, 'user-2');
    expect(out).toBe(result);
  });

  it('POST /vertices/:vertexId/runs is guarded by OrgRunRateLimitGuard (SVC-SEC-050 — was the only run-creation route on this controller without the guard)', () => {
    const proto = FlowExecutionController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
    const guards = Reflect.getMetadata(GUARDS_METADATA, proto.runVertex) as unknown[] | undefined;
    expect(guards).toContain(OrgRunRateLimitGuard);
  });

  it('POST /runs (runFlow) is still guarded by OrgRunRateLimitGuard (regression guard — pre-existing coverage)', () => {
    const proto = FlowExecutionController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
    const guards = Reflect.getMetadata(GUARDS_METADATA, proto.runFlow) as unknown[] | undefined;
    expect(guards).toContain(OrgRunRateLimitGuard);
  });
});
