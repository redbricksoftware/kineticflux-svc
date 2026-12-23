import { Test, TestingModule } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { NO_PERMISSION_CHECK_KEY } from '../../auth/decorators/permissions.decorator.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { OAuthAuthorizationService, type ConsentRequestView } from '../services/oauthAuthorization.service.js';
import { OAuthConsentController } from './oauthConsent.controller.js';

const TICKET = 'raw-ticket-abc123';
const USER: RequestUser = { sub: 'user-1', username: 'alice', tokenVersion: 1, userPermissions: [], mustChangePassword: false };

const VIEW: ConsentRequestView = {
  clientName: 'Test MCP Client',
  redirectHost: 'inspector.example.com',
  clientVerified: false,
  organizationName: 'Acme Inc',
  serverName: 'HR Tools',
  serverSlug: 'hr-tools',
  scopes: ['mcp'],
  eligible: true,
  autoApprovable: false,
};

describe('OAuthConsentController', () => {
  let controller: OAuthConsentController;
  let service: { getConsentRequest: jest.Mock; approve: jest.Mock; deny: jest.Mock };
  let reflector: Reflector;

  beforeEach(async () => {
    service = { getConsentRequest: jest.fn(), approve: jest.fn(), deny: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [OAuthConsentController],
      providers: [{ provide: OAuthAuthorizationService, useValue: service }, Reflector],
    }).compile();

    controller = module.get(OAuthConsentController);
    reflector = module.get(Reflector);
  });

  // ─── Permission metadata ────────────────────────────────────────────────

  describe('permission metadata', () => {
    it('every handler carries @NoPermissionCheck() (authenticated, no specific permission)', () => {
      const proto = OAuthConsentController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
      for (const method of ['getConsentRequest', 'approve', 'deny']) {
        expect(reflector.get<boolean>(NO_PERMISSION_CHECK_KEY, proto[method])).toBe(true);
      }
    });
  });

  // ─── getConsentRequest() ────────────────────────────────────────────────

  describe('getConsentRequest()', () => {
    it('delegates to service.getConsentRequest with the ticket + current user and returns the view verbatim', async () => {
      service.getConsentRequest.mockResolvedValue(VIEW);

      const result = await controller.getConsentRequest(TICKET, USER);

      expect(service.getConsentRequest).toHaveBeenCalledWith(TICKET, USER);
      expect(result).toEqual(VIEW);
    });

    it('propagates a NotFoundException thrown by the service (expired/unknown/consumed ticket)', async () => {
      const err = new Error('not found');
      service.getConsentRequest.mockRejectedValue(err);

      await expect(controller.getConsentRequest(TICKET, USER)).rejects.toThrow(err);
    });
  });

  // ─── approve() ──────────────────────────────────────────────────────────

  describe('approve()', () => {
    it('delegates to service.approve with the ticket + current user and returns { redirectTo }', async () => {
      service.approve.mockResolvedValue({ redirectTo: 'https://client.example.com/callback?code=abc' });

      const result = await controller.approve(TICKET, USER);

      expect(service.approve).toHaveBeenCalledWith(TICKET, USER);
      expect(result).toEqual({ redirectTo: 'https://client.example.com/callback?code=abc' });
    });

    it('propagates a service error (e.g. ineligible/already-handled) rather than swallowing it', async () => {
      const err = new Error('forbidden');
      service.approve.mockRejectedValue(err);

      await expect(controller.approve(TICKET, USER)).rejects.toThrow(err);
    });
  });

  // ─── deny() ─────────────────────────────────────────────────────────────

  describe('deny()', () => {
    it('delegates to service.deny with the ticket + current user and returns { redirectTo }', async () => {
      service.deny.mockResolvedValue({ redirectTo: 'https://client.example.com/callback?error=access_denied' });

      const result = await controller.deny(TICKET, USER);

      expect(service.deny).toHaveBeenCalledWith(TICKET, USER);
      expect(result).toEqual({ redirectTo: 'https://client.example.com/callback?error=access_denied' });
    });

    it('propagates a service error rather than swallowing it', async () => {
      const err = new Error('not found');
      service.deny.mockRejectedValue(err);

      await expect(controller.deny(TICKET, USER)).rejects.toThrow(err);
    });
  });
});
