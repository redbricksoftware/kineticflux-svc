import { Reflector } from '@nestjs/core';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator.js';
import { ProServiceQuoteController } from './pro-service-quote.controller.js';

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
