import { UnauthorizedException } from '@nestjs/common';
import { User } from '@kineticflux/shared-dto';
import { AccessTokenStrategy, AccessTokenPayload, buildAccessTokenStrategyOptions } from './accessToken.strategy.js';
import type { UserService } from '../services/user.service.js';

class FakeUserService {
  rows: Partial<User>[] = [];
  findActiveById(userId: string): Promise<User | null> {
    return Promise.resolve((this.rows.find((r) => r.userId === userId) as User | undefined) ?? null);
  }
}

describe('AccessTokenStrategy options', () => {
  it('pins HS256 as the only accepted verification algorithm (G13)', () => {
    const opts = buildAccessTokenStrategyOptions('test-secret');
    expect(opts.algorithms).toEqual(['HS256']);
    expect(opts.ignoreExpiration).toBe(false);
    expect(opts.secretOrKey).toBe('test-secret');
  });
});

describe('AccessTokenStrategy.validate', () => {
  const payload: AccessTokenPayload = {
    sub: 'u1',
    username: 'a@b',
    tokenVersion: 7,
    userPermissions: [],
    iat: 1,
    exp: 2,
  };

  it('returns the request-user shape when tokenVersion matches', async () => {
    const userSvc = new FakeUserService();
    userSvc.rows = [{ userId: 'u1', tokenVersion: 7, isAccountActive: true }];
    const sut = new AccessTokenStrategy(userSvc as unknown as UserService, 'test-secret');

    expect(await sut.validate(payload)).toEqual({
      sub: 'u1',
      username: 'a@b',
      tokenVersion: 7,
      userPermissions: [],
      iat: 1,
      exp: 2,
    });
  });

  it('throws UnauthorizedException when tokenVersion is stale', async () => {
    const userSvc = new FakeUserService();
    userSvc.rows = [{ userId: 'u1', tokenVersion: 8, isAccountActive: true }];
    const sut = new AccessTokenStrategy(userSvc as unknown as UserService, 'test-secret');
    await expect(sut.validate(payload)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('throws UnauthorizedException when user is missing or inactive', async () => {
    const userSvc = new FakeUserService();
    userSvc.rows = [];
    const sut = new AccessTokenStrategy(userSvc as unknown as UserService, 'test-secret');
    await expect(sut.validate(payload)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('copies mustChangePassword from the DB user onto RequestUser', async () => {
    const userSvc = new FakeUserService();
    userSvc.rows = [{ userId: 'u1', tokenVersion: 7, isAccountActive: true, mustChangePassword: true }];
    const sut = new AccessTokenStrategy(userSvc as unknown as UserService, 'test-secret');

    const out = await sut.validate(payload);

    expect(out.mustChangePassword).toBe(true);
  });
});
