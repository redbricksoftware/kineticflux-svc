import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PasswordChangeRequiredGuard } from './passwordChangeRequired.guard.js';

function ctxWith(user: unknown): ExecutionContext {
  return {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as unknown as ExecutionContext;
}

describe('PasswordChangeRequiredGuard', () => {
  let reflector: { getAllAndOverride: jest.Mock };
  let guard: PasswordChangeRequiredGuard;

  beforeEach(() => {
    reflector = { getAllAndOverride: jest.fn().mockReturnValue(undefined) };
    guard = new PasswordChangeRequiredGuard(reflector as unknown as Reflector);
  });

  it('allows when flag is false', () => {
    expect(guard.canActivate(ctxWith({ mustChangePassword: false }))).toBe(true);
  });

  it('allows unauthenticated (@Public) routes', () => {
    reflector.getAllAndOverride.mockReturnValueOnce(true); // IS_PUBLIC_KEY
    expect(guard.canActivate(ctxWith(undefined))).toBe(true);
  });

  it('allows @AllowedDuringPasswordChange routes even when flagged', () => {
    reflector.getAllAndOverride.mockReturnValueOnce(undefined).mockReturnValueOnce(true);
    expect(guard.canActivate(ctxWith({ mustChangePassword: true }))).toBe(true);
  });

  it('rejects flagged users elsewhere with PASSWORD_CHANGE_REQUIRED', () => {
    expect(() => guard.canActivate(ctxWith({ mustChangePassword: true }))).toThrow(ForbiddenException);
    try {
      guard.canActivate(ctxWith({ mustChangePassword: true }));
    } catch (e) {
      expect((e as ForbiddenException).getResponse()).toMatchObject({ code: 'PASSWORD_CHANGE_REQUIRED' });
    }
  });
});
