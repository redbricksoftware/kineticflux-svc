import { NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionENUM, QuoteStatusENUM } from '@kineticflux/shared-dto';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator.js';
import { ProServiceQuoteController } from './pro-service-quote.controller.js';
import type { ProServiceQuoteService } from '../services/pro-service-quote.service.js';

/**
 * SVC-ARCH-007: the mutating PATCH route must require the requester write-class
 * permission (PRO_SERVICE_QUOTE_SUBMIT), the same one the create/preview POST
 * endpoints use — NOT the read-only PRO_SERVICE_QUOTE_VIEW. Reflect the
 * @RequirePermissions metadata off each handler to lock the contract.
 */
describe('ProServiceQuoteController — permission metadata', () => {
  const reflector = new Reflector();
  const proto = ProServiceQuoteController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;

  it('preview requires the write-class PRO_SERVICE_QUOTE_SUBMIT', () => {
    const meta = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.preview);
    expect(meta).toContain(PermissionENUM.PRO_SERVICE_QUOTE_SUBMIT);
  });

  it('submit requires the write-class PRO_SERVICE_QUOTE_SUBMIT', () => {
    const meta = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.submit);
    expect(meta).toContain(PermissionENUM.PRO_SERVICE_QUOTE_SUBMIT);
  });

  it('SVC-ARCH-007: mutating PATCH requires PRO_SERVICE_QUOTE_SUBMIT, not the read-only VIEW perm', () => {
    const meta = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.patch);
    expect(meta).toContain(PermissionENUM.PRO_SERVICE_QUOTE_SUBMIT);
    expect(meta).not.toContain(PermissionENUM.PRO_SERVICE_QUOTE_VIEW);
  });

  it('read routes (list / get) keep the read-only PRO_SERVICE_QUOTE_VIEW', () => {
    expect(reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.list)).toContain(PermissionENUM.PRO_SERVICE_QUOTE_VIEW);
    expect(reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.get)).toContain(PermissionENUM.PRO_SERVICE_QUOTE_VIEW);
  });
});

/**
 * SVC-BUG-033: patch() previously wrapped `svc.getOwn(...)` in a bare
 * `.catch()` that turned EVERY failure — including infrastructure errors
 * like a DB connection loss or timeout, not just a genuinely-missing/wrong-org
 * quote — into a 404. getOwn already throws NotFoundException for the
 * missing-quote case, so the catch only ever masked real outages. Mirrors the
 * sibling get() handler, which had the identical swallow removed under
 * svc-29-F6.
 */
describe('ProServiceQuoteController.patch — getOwn errors are not swallowed into a 404', () => {
  const user = { sub: 'user-1', username: 'user-1', tokenVersion: 0, userPermissions: [], mustChangePassword: false };

  function buildController(getOwn: jest.Mock): ProServiceQuoteController {
    const svc = { getOwn, patchOrg: jest.fn(), toOrgRead: jest.fn() } as unknown as ProServiceQuoteService;
    return new ProServiceQuoteController(svc);
  }

  it('propagates a genuinely-missing quote as NotFoundException (getOwn already throws it)', async () => {
    const notFound = new NotFoundException('quote_not_found');
    const controller = buildController(jest.fn().mockRejectedValue(notFound));

    await expect(controller.patch('org-1', 'quote-1', { orgNotes: 'x' }, user)).rejects.toBe(notFound);
  });

  it('propagates an infrastructure error from getOwn AS-IS, not as a 404 (regression for the removed swallow-catch)', async () => {
    const infraError = new Error('connection terminated unexpectedly');
    const controller = buildController(jest.fn().mockRejectedValue(infraError));

    await expect(controller.patch('org-1', 'quote-1', { orgNotes: 'x' }, user)).rejects.toBe(infraError);
  });

  it('still succeeds when getOwn resolves — status field is not touched, so only orgNotes flows through', async () => {
    const svc = {
      getOwn: jest.fn().mockResolvedValue({ requesterUserId: 'user-1' }),
      patchOrg: jest.fn().mockResolvedValue({ id: 'quote-1', status: QuoteStatusENUM.OPEN }),
      toOrgRead: jest.fn().mockReturnValue({ id: 'quote-1' }),
    } as unknown as ProServiceQuoteService;
    const controller = new ProServiceQuoteController(svc);

    const out = await controller.patch('org-1', 'quote-1', { orgNotes: 'x' }, user);

    expect(out).toEqual({ id: 'quote-1' });
  });
});
