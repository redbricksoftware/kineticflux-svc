import { NotFoundException } from '@nestjs/common';
import { TierKeyENUM } from '@kineticflux/shared-dto/enums/tierKey.enum';
import { InternalResolveTierController } from './internalResolveTier.controller.js';
import { TierCapabilityMissError } from '../errors/tierResolution.errors.js';
import { InternalRunnerGuard } from '../../artifacts/guards/internal-runner.guard.js';
import { assertControllerGuardMetadata } from '../../../test-support/assertControllerGuardMetadata.js';

describe('InternalResolveTierController — authz wiring (SVC-TEST-103)', () => {
  // This is the ONE controller that mints plaintext platform LLM credentials.
  // It is @Public() (exempt from the global AccessTokenGuard/PermissionsRESTGuard
  // pair) BECAUSE its own InternalRunnerGuard (SVC_INTERNAL_TOKEN bearer + v2
  // HMAC) is the entire auth story. If @UseGuards(InternalRunnerGuard) were
  // ever dropped while @Public() remained, the route would be fully
  // UNAUTHENTICATED — Public() exempts BOTH global APP_GUARDs, and nothing
  // else stands in front of this handler. Pin both halves of that contract.
  it('carries InternalRunnerGuard AND @Public() together (dropping either half is a live authn hole)', () => {
    assertControllerGuardMetadata({
      controllerClass: InternalResolveTierController,
      expectedGuards: [InternalRunnerGuard],
      expectPublic: true,
    });
  });
});

describe('InternalResolveTierController', () => {
  const flowRunRead = { findOne: jest.fn(), manager: { connection: { name: 'read' } } };
  // RES-SVC-12r: consulted only on a replica miss. Distinct connection sentinels
  // matter — findWithReplicaFallback skips the fallback when both repos share a
  // connection, which would make the fallback case below vacuous.
  const flowRunPrimary = { findOne: jest.fn(), manager: { connection: { name: 'default' } } };
  const resolution = { resolveTier: jest.fn() };
  const ctrl = new InternalResolveTierController(flowRunRead as never, flowRunPrimary as never, resolution as never);

  const dto = {
    tierKey: TierKeyENUM.FOCUS,
    needsTools: true,
    needsVision: false,
    needsStructuredOutput: false,
    estimatedPromptTokens: 1000,
  };

  beforeEach(() => {
    flowRunRead.findOne.mockReset();
    resolution.resolveTier.mockReset();
  });

  it('404s when the run does not exist', async () => {
    flowRunRead.findOne.mockResolvedValueOnce(null);
    await expect(ctrl.resolveTier('run-x', dto)).rejects.toThrow('flow run not found');
    expect(resolution.resolveTier).not.toHaveBeenCalled();
  });

  it('404s (defense in depth) when the run is pinned to an on-prem agent', async () => {
    flowRunRead.findOne.mockResolvedValueOnce({ flowRunId: 'run-1', organizationId: 'org-1', executionTargetAgentId: 'agent-1' });
    await expect(ctrl.resolveTier('run-1', dto)).rejects.toThrow('KF tiers are not available for on-prem execution');
    expect(resolution.resolveTier).not.toHaveBeenCalled();
  });

  it('resolves the tier using the derived orgId + the request needs', async () => {
    flowRunRead.findOne.mockResolvedValueOnce({ flowRunId: 'run-1', organizationId: 'org-1', executionTargetAgentId: null });
    resolution.resolveTier.mockResolvedValueOnce({ tierKey: TierKeyENUM.FOCUS, tierVersion: '1.0', candidates: [] });

    const result = await ctrl.resolveTier('run-1', dto);

    expect(resolution.resolveTier).toHaveBeenCalledWith({
      tierKey: TierKeyENUM.FOCUS,
      versionPin: undefined,
      orgId: 'org-1',
      needs: { tools: true, vision: false, structuredOutput: false, estimatedPromptTokens: 1000 },
    });
    expect(result).toEqual({ tierKey: TierKeyENUM.FOCUS, tierVersion: '1.0', candidates: [] });
  });

  it('passes versionPin through when present on the request', async () => {
    flowRunRead.findOne.mockResolvedValueOnce({ flowRunId: 'run-1', organizationId: 'org-1', executionTargetAgentId: null });
    resolution.resolveTier.mockResolvedValueOnce({ tierKey: TierKeyENUM.FOCUS, tierVersion: '2.0', candidates: [] });

    await ctrl.resolveTier('run-1', { ...dto, versionPin: '2.0' });

    expect(resolution.resolveTier).toHaveBeenCalledWith(expect.objectContaining({ versionPin: '2.0' }));
  });

  it('surfaces a TierCapabilityMissError from the resolution service as a 400', async () => {
    flowRunRead.findOne.mockResolvedValueOnce({ flowRunId: 'run-1', organizationId: 'org-1', executionTargetAgentId: null });
    resolution.resolveTier.mockRejectedValueOnce(new TierCapabilityMissError('no candidate can serve this step'));

    const promise = ctrl.resolveTier('run-1', dto);
    await expect(promise).rejects.toThrow('no candidate can serve this step');
    await expect(promise).rejects.toMatchObject({ status: 400 });
  });

  it('does not throw NotFoundException for a valid run (sanity: guard order)', async () => {
    flowRunRead.findOne.mockResolvedValueOnce({ flowRunId: 'run-1', organizationId: 'org-1', executionTargetAgentId: undefined });
    resolution.resolveTier.mockResolvedValueOnce({ tierKey: TierKeyENUM.FOCUS, tierVersion: '1.0', candidates: [] });
    await expect(ctrl.resolveTier('run-1', dto)).resolves.not.toThrow(NotFoundException);
  });
});
