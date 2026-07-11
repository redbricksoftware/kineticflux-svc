import { Test, TestingModule } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { ForbiddenException } from '@nestjs/common';
import { ConsentAckModeENUM, ConsentFrequencyENUM, ConsentGateTypeENUM, PendingConsentNoticeDTO } from '@kineticflux/shared-dto';
import { NO_PERMISSION_CHECK_KEY } from '../../auth/decorators/permissions.decorator.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { SKIP_CONSENT_KEY } from '../decorators/consent.decorators.js';
import { ConsentEvaluationService } from '../services/consentEvaluation.service.js';
import { ConsentController } from './consent.controller.js';

const ORG_ID = '00000000-0000-0000-0000-000000000010';
const OTHER_ORG_ID = '00000000-0000-0000-0000-000000000011';
const NOTICE_ID = '00000000-0000-0000-0000-000000000012';
const USER_ID = '00000000-0000-0000-0000-000000000013';

function makeUser(userId = USER_ID): RequestUser {
  return { sub: userId, username: 'member', tokenVersion: 1, userPermissions: [], mustChangePassword: false };
}

function makePending(): PendingConsentNoticeDTO {
  return {
    noticeId: NOTICE_ID,
    key: 'community-templates-disclaimer',
    title: 'Community Templates',
    body: 'Body',
    version: 1,
    gateType: ConsentGateTypeENUM.FEATURE,
    featureKey: null,
    minAckRole: null,
    ackMode: ConsentAckModeENUM.PER_USER,
    frequency: ConsentFrequencyENUM.ONCE,
    canSign: true,
    satisfied: false,
  };
}

interface ConsentEvaluationServiceMock {
  computePending: jest.Mock;
  acknowledge: jest.Mock;
}

describe('ConsentController', () => {
  let controller: ConsentController;
  let evaluation: ConsentEvaluationServiceMock;
  let reflector: Reflector;

  beforeEach(async () => {
    evaluation = {
      computePending: jest.fn(),
      acknowledge: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [ConsentController],
      providers: [{ provide: ConsentEvaluationService, useValue: evaluation }, Reflector],
    }).compile();

    controller = module.get(ConsentController);
    reflector = module.get(Reflector);
  });

  describe('metadata', () => {
    // SkipConsent is class-level: the consent endpoints must never be
    // consent-gated themselves, or a blocked caller could never reach the
    // route that lets them clear the block (deadlock).
    it('is never itself consent-gated (@SkipConsent at class level)', () => {
      expect(reflector.get<boolean>(SKIP_CONSENT_KEY, ConsentController)).toBe(true);
    });

    // Both handlers opt out of PermissionsRESTGuard's permission check —
    // pending/acknowledge apply to every authenticated org member regardless
    // of their role's granted permissions. NOTE: @NoPermissionCheck() skips
    // the PERMISSION check only; AccessTokenGuard + PermissionsRESTGuard
    // still run and still require a valid, authenticated caller.
    it('pending() and acknowledge() opt out of the permission check via @NoPermissionCheck', () => {
      const handlers = ConsentController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      expect(reflector.get<boolean>(NO_PERMISSION_CHECK_KEY, handlers.pending)).toBe(true);
      expect(reflector.get<boolean>(NO_PERMISSION_CHECK_KEY, handlers.acknowledge)).toBe(true);
    });
  });

  describe('pending()', () => {
    it('delegates to evaluation.computePending with orgId and user.sub', async () => {
      const pending = [makePending()];
      evaluation.computePending.mockResolvedValue(pending);

      const result = await controller.pending(ORG_ID, makeUser());

      expect(evaluation.computePending).toHaveBeenCalledWith(ORG_ID, USER_ID);
      expect(result).toEqual(pending);
    });
  });

  describe('acknowledge()', () => {
    it('delegates to evaluation.acknowledge with orgId, user.sub, noticeId, and body — returns void (204)', async () => {
      evaluation.acknowledge.mockResolvedValue(undefined);
      const dto = { noticeVersion: 1 };

      const result = await controller.acknowledge(ORG_ID, NOTICE_ID, makeUser(), dto);

      expect(evaluation.acknowledge).toHaveBeenCalledWith(ORG_ID, USER_ID, NOTICE_ID, dto);
      expect(result).toBeUndefined();
    });

    // SECURITY: the controller is a thin pass-through — it forwards whatever
    // orgId is in the URL and whatever user.sub the access token carries. It
    // does NOT itself verify the caller belongs to that org. Cross-org
    // enforcement lives in ConsentEvaluationService.acknowledge, which looks
    // up the caller's RoleMembership scoped to (userId, organizationId) and
    // throws ForbiddenException when it resolves to a null role (Task-5 rule
    // 6 — "Only an active org member may acknowledge a consent notice"). So a
    // user from a second org hitting a foreign orgId 403s at the service, not
    // the controller — this test documents that the controller relies on
    // (and does not duplicate) that service-level check.
    it('does not itself gate cross-org access — propagates the service ForbiddenException for a foreign orgId', async () => {
      evaluation.acknowledge.mockRejectedValue(new ForbiddenException('Only an active org member may acknowledge a consent notice'));
      const dto = { noticeVersion: 1 };

      await expect(controller.acknowledge(OTHER_ORG_ID, NOTICE_ID, makeUser(), dto)).rejects.toThrow(ForbiddenException);
      expect(evaluation.acknowledge).toHaveBeenCalledWith(OTHER_ORG_ID, USER_ID, NOTICE_ID, dto);
    });
  });
});
