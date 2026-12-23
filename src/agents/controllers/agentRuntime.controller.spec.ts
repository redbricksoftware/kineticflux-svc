// svc/src/agents/controllers/agentRuntime.controller.spec.ts
import { Test } from '@nestjs/testing';
import { AgentStatusENUM } from '@kineticflux/shared-dto';
import { AgentRuntimeController } from './agentRuntime.controller.js';
import { AgentRuntimeService } from '../services/agentRuntime.service.js';
import { AgentBearerGuard } from '../guards/agentBearer.guard.js';
import { AgentSecretsService } from '../services/agentSecrets.service.js';
import { ThrottlerModule } from '@nestjs/throttler';
import { AgentAuthService } from '../services/agentAuth.service.js';
import type { RequestWithAgent } from '../guards/agentBearer.guard.js';
import type { AgentContext } from '../services/agentAuth.service.js';

const agentCtx: AgentContext = {
  agentId: 'agent-1',
  organizationId: 'org-1',
  status: AgentStatusENUM.ACTIVE,
  runsMaxConcurrent: 5,
};

const makeReq = (agent: AgentContext): RequestWithAgent => ({ agent }) as RequestWithAgent;

describe('AgentRuntimeController', () => {
  let controller: AgentRuntimeController;
  let runtime: { listAssignedRuns: jest.Mock };

  beforeEach(async () => {
    runtime = { listAssignedRuns: jest.fn().mockResolvedValue({ items: [] }) };

    const module = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 1000 }])],
      controllers: [AgentRuntimeController],
      providers: [
        { provide: AgentRuntimeService, useValue: runtime },
        { provide: AgentSecretsService, useValue: {} },
        // The controller-scoped guard is instantiated by Nest even when it is
        // not exercised, so its own dependency must resolve.
        { provide: AgentAuthService, useValue: { verifyBearer: jest.fn() } },
        AgentBearerGuard,
      ],
    }).compile();

    controller = module.get(AgentRuntimeController);
  });

  describe('GET /agent/runs/assigned', () => {
    it('passes the guard-verified agent context through, not anything from the request', async () => {
      await controller.listAssignedRuns(makeReq(agentCtx));

      // `req.agent` is written by AgentBearerGuard from the verified bearer.
      // The route takes no params and no body precisely so an agent cannot ask
      // about another agent's or another org's runs.
      expect(runtime.listAssignedRuns).toHaveBeenCalledTimes(1);
      expect(runtime.listAssignedRuns).toHaveBeenCalledWith(agentCtx);
    });

    it('scopes to whichever agent the bearer resolved to', async () => {
      const other: AgentContext = { ...agentCtx, agentId: 'agent-9', organizationId: 'org-9' };

      await controller.listAssignedRuns(makeReq(other));

      expect(runtime.listAssignedRuns).toHaveBeenCalledWith(other);
    });

    it('returns the service envelope unchanged', async () => {
      runtime.listAssignedRuns.mockResolvedValue({ items: [{ flowRunId: 'run-1' }] });

      await expect(controller.listAssignedRuns(makeReq(agentCtx))).resolves.toEqual({
        items: [{ flowRunId: 'run-1' }],
      });
    });
  });

  it('is guarded by AgentBearerGuard', () => {
    // The route carries no per-request identity of its own, so the
    // controller-level guard IS the access control. Assert the metadata rather
    // than trusting the decorator to still be there after a refactor.
    const guards = Reflect.getMetadata('__guards__', AgentRuntimeController) as unknown[] | undefined;
    expect(guards).toContain(AgentBearerGuard);
  });
});
