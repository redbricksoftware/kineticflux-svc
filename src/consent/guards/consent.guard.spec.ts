import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ConsentAckModeENUM, ConsentFeatureKeyENUM, ConsentFrequencyENUM, ConsentGateTypeENUM, PendingConsentNoticeDTO } from '@kineticflux/shared-dto';
import { ConsentGuard } from './consent.guard.js';
import { REQUIRES_CONSENT_KEY, SKIP_CONSENT_KEY } from '../decorators/consent.decorators.js';
import { IS_PUBLIC_KEY } from '../../auth/decorators/public.decorator.js';
import { ConsentRequiredException } from '../exceptions/consentRequired.exception.js';
import { ConsentEvaluationService } from '../services/consentEvaluation.service.js';

function makePendingNotice(overrides: Partial<PendingConsentNoticeDTO> = {}): PendingConsentNoticeDTO {
  return {
    noticeId: '00000000-0000-0000-0000-000000000001',
    key: 'terms-of-service',
    title: 'Terms of Service',
    body: 'Please read before proceeding.',
    version: 1,
    gateType: ConsentGateTypeENUM.APP_WIDE,
    featureKey: null,
    minAckRole: null,
    ackMode: ConsentAckModeENUM.PER_USER,
    frequency: ConsentFrequencyENUM.ONCE,
    canSign: true,
    satisfied: false,
    ...overrides,
  };
}

type EvaluationMock = { assertAppWideConsent: jest.Mock; assertFeatureConsent: jest.Mock };

/**
 * Builds an ExecutionContext + a key-aware Reflector mock, mirroring
 * permissionsREST.guard.spec.ts's buildKeyedScenario — each metadata key
 * (IS_PUBLIC_KEY, SKIP_CONSENT_KEY, REQUIRES_CONSENT_KEY) is set independently.
 */
function buildScenario(meta: { isPublic?: boolean; skipConsent?: boolean; requiresConsent?: ConsentFeatureKeyENUM; user?: unknown; params?: Record<string, string> }): { ctx: ExecutionContext; reflector: Reflector } {
  const reflector = {
    getAllAndOverride: jest.fn((key: string) => {
      if (key === IS_PUBLIC_KEY) return meta.isPublic;
      if (key === SKIP_CONSENT_KEY) return meta.skipConsent;
      if (key === REQUIRES_CONSENT_KEY) return meta.requiresConsent;
      return undefined;
    }),
  } as unknown as Reflector;
  const ctx = {
    getClass: () => ({ name: 'TestController' }),
    getHandler: () => ({ name: 'testHandler' }),
    switchToHttp: () => ({ getRequest: () => ({ user: meta.user, params: meta.params ?? {} }) }),
  } as unknown as ExecutionContext;
  return { ctx, reflector };
}

describe('ConsentGuard', () => {
  let evaluation: EvaluationMock;

  beforeEach(() => {
    evaluation = { assertAppWideConsent: jest.fn().mockResolvedValue(undefined), assertFeatureConsent: jest.fn().mockResolvedValue(undefined) };
  });

  it('skips a @Public() route without touching req.user or the evaluation service', async () => {
    const { ctx, reflector } = buildScenario({ isPublic: true, user: undefined });
    const guard = new ConsentGuard(reflector, evaluation as unknown as ConsentEvaluationService);
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(evaluation.assertAppWideConsent).not.toHaveBeenCalled();
  });

  it('skips a @SkipConsent() route', async () => {
    const { ctx, reflector } = buildScenario({ skipConsent: true, user: { sub: 'u1' }, params: { orgId: 'org-A' } });
    const guard = new ConsentGuard(reflector, evaluation as unknown as ConsentEvaluationService);
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(evaluation.assertAppWideConsent).not.toHaveBeenCalled();
  });

  it('fails closed (returns false) on a non-public, non-skip-consent route with no request.user — a guard-wiring bug (AccessTokenGuard should have run first), never a silent consent bypass', async () => {
    const { ctx, reflector } = buildScenario({ user: undefined, params: { orgId: 'org-A' } });
    const guard = new ConsentGuard(reflector, evaluation as unknown as ConsentEvaluationService);
    await expect(guard.canActivate(ctx)).resolves.toBe(false);
    expect(evaluation.assertAppWideConsent).not.toHaveBeenCalled();
  });

  it('never calls assertAppWideConsent on a non-org route (no :orgId)', async () => {
    const { ctx, reflector } = buildScenario({ user: { sub: 'u1' } });
    const guard = new ConsentGuard(reflector, evaluation as unknown as ConsentEvaluationService);
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(evaluation.assertAppWideConsent).not.toHaveBeenCalled();
  });

  it('throws ConsentRequiredException when an org route has a pending APP_WIDE notice', async () => {
    const notices = [makePendingNotice()];
    evaluation.assertAppWideConsent.mockRejectedValue(new ConsentRequiredException(notices));
    const { ctx, reflector } = buildScenario({ user: { sub: 'u1' }, params: { orgId: 'org-A' } });
    const guard = new ConsentGuard(reflector, evaluation as unknown as ConsentEvaluationService);

    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(ConsentRequiredException);
    expect(evaluation.assertAppWideConsent).toHaveBeenCalledWith('org-A', 'u1', expect.any(Object));
    try {
      await guard.canActivate(ctx);
      throw new Error('expected canActivate to throw');
    } catch (err) {
      const response = (err as ConsentRequiredException).getResponse() as { code: string; notices: unknown };
      expect(response.code).toBe('CONSENT_REQUIRED');
      expect(Array.isArray(response.notices)).toBe(true);
    }
  });

  it('throws ConsentRequiredException when @RequiresConsent is unsatisfied', async () => {
    const notices = [makePendingNotice({ gateType: ConsentGateTypeENUM.FEATURE, featureKey: ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES })];
    evaluation.assertFeatureConsent.mockRejectedValue(new ConsentRequiredException(notices));
    const { ctx, reflector } = buildScenario({ requiresConsent: ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES, user: { sub: 'u1' }, params: { orgId: 'org-A' } });
    const guard = new ConsentGuard(reflector, evaluation as unknown as ConsentEvaluationService);

    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(ConsentRequiredException);
    expect(evaluation.assertFeatureConsent).toHaveBeenCalledWith(ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES, 'org-A', 'u1', expect.any(Object));
  });

  it('passes when @RequiresConsent is satisfied (assertFeatureConsent no-ops)', async () => {
    const { ctx, reflector } = buildScenario({ requiresConsent: ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES, user: { sub: 'u1' }, params: { orgId: 'org-A' } });
    const guard = new ConsentGuard(reflector, evaluation as unknown as ConsentEvaluationService);

    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(evaluation.assertAppWideConsent).toHaveBeenCalledWith('org-A', 'u1', expect.any(Object));
    expect(evaluation.assertFeatureConsent).toHaveBeenCalledWith(ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES, 'org-A', 'u1', expect.any(Object));
  });

  it('SVC-PERF-003: passes the SAME request-scope object to both assertAppWideConsent and assertFeatureConsent, so ConsentEvaluationService can share one role lookup between them', async () => {
    const { ctx, reflector } = buildScenario({ requiresConsent: ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES, user: { sub: 'u1' }, params: { orgId: 'org-A' } });
    const guard = new ConsentGuard(reflector, evaluation as unknown as ConsentEvaluationService);

    await guard.canActivate(ctx);

    const appWideArg = (evaluation.assertAppWideConsent.mock.calls[0] as unknown[])[2];
    const featureArg = (evaluation.assertFeatureConsent.mock.calls[0] as unknown[])[3];
    expect(appWideArg).toBeDefined();
    expect(appWideArg).toBe(featureArg);
  });

  it('throws a dev-time misuse Error when @RequiresConsent decorates a route with no :orgId', async () => {
    const { ctx, reflector } = buildScenario({ requiresConsent: ConsentFeatureKeyENUM.COMMUNITY_TEMPLATES, user: { sub: 'u1' } });
    const guard = new ConsentGuard(reflector, evaluation as unknown as ConsentEvaluationService);

    await expect(guard.canActivate(ctx)).rejects.toThrow('@RequiresConsent used on a route without :orgId');
    expect(evaluation.assertFeatureConsent).not.toHaveBeenCalled();
  });
});
