import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { RefreshTokenSession, RoleMembership, User } from '@kineticflux/shared-dto';
import { createHash } from 'crypto';
import { Repository } from 'typeorm';
import type { AuthService as AuthServiceType } from './auth.service.js';

// Mirror auth.service.ts's hashJti — sha256 hex of the JTI used as the
// indexed lookup key for refresh sessions.
const hashJti = (jti: string) => createHash('sha256').update(jti).digest('hex');

const TEST_PWHASH = '$2b$10$abcdefghijklmnopqrstuuRzWZcCk6gPN8qD4x.KFLZqJxcRdTmHa'; // bcrypt('right-password', 10)

const fakeBcrypt = {
  compare: jest.fn(async (plain: string, hash: string) => plain === 'right-password' && hash === TEST_PWHASH),
  hash: jest.fn(async (plain: string) => `hashed:${plain}`),
};
jest.unstable_mockModule('bcrypt', () => ({
  compare: fakeBcrypt.compare,
  hash: fakeBcrypt.hash,
}));

const { AuthService } = await import('./auth.service.js');

function fakeMailer(): { send: jest.Mock } {
  return { send: jest.fn(async () => undefined) };
}

class FakeUserService {
  user: User | null = null;
  async findActiveByEmail(): Promise<User | null> {
    return this.user;
  }
  async findActiveById(): Promise<User | null> {
    return this.user;
  }
  async computeUserPermissions(): Promise<any[]> {
    return [];
  }
}

function repoStub<T>(rows: T[]): Repository<T> & {
  rows: T[];
  deleteQueryBuilder: { execute: jest.Mock; where: jest.Mock };
} {
  const out: any = { rows };
  // Match top-level fields with strict equality and one level of nested
  // object fields with shallow equality, mirroring TypeORM's `where`
  // semantics for relation predicates like `{ user: { userId } }`.
  const matches = (row: any, where: any): boolean => Object.entries(where).every(([k, v]) => (v !== null && typeof v === 'object' ? Object.entries(v).every(([k2, v2]) => row[k]?.[k2] === v2) : row[k] === v));
  out.findOne = jest.fn(async (opts: any) => rows.find((r: any) => matches(r, opts.where)) ?? null);
  out.find = jest.fn(async () => rows);
  out.save = jest.fn(async (entity: any) => {
    rows.push(entity);
    return entity;
  });
  out.create = jest.fn((dto: any) => ({ ...dto }));
  // Row-aware delete so the M3 "only one of two concurrent refreshes wins"
  // contract is exercised: the first delete of a matching row removes it and
  // reports affected:1; a second concurrent delete of the now-gone row reports
  // affected:0. A delete with no `where` (or no match) reports affected:0.
  out.delete = jest.fn(async (where?: any) => {
    if (!where) return { affected: 0 };
    const before = rows.length;
    for (let i = rows.length - 1; i >= 0; i--) {
      if (matches(rows[i], where)) rows.splice(i, 1);
    }
    return { affected: before - rows.length };
  });
  out.update = jest.fn(async () => ({ affected: 1 }));
  // Chained query builder for `repo.createQueryBuilder().delete().where(...).execute()`
  const dqb: any = { execute: jest.fn(async () => ({ affected: 0, raw: [] })) };
  dqb.where = jest.fn(() => dqb);
  dqb.andWhere = jest.fn(() => dqb);
  dqb.from = jest.fn(() => dqb);
  out.deleteQueryBuilder = dqb;
  out.createQueryBuilder = jest.fn(() => ({ delete: jest.fn(() => dqb) }));
  return out;
}

describe('AuthService.login', () => {
  const u: User = {
    userId: 'u1',
    emailOrUserName: 'a@b',
    name: 'A',
    hashedPassword: TEST_PWHASH,
    tokenVersion: 0,
    isAccountActive: true,
  } as User;

  function build() {
    const userSvc = new FakeUserService();
    const sessionRepo = repoStub<RefreshTokenSession>([]);
    const userRepo = repoStub<User>([]);
    const jwt = {
      signAsync: jest.fn(async (payload, opts) => `signed:${JSON.stringify(payload)}:${opts?.secret}`),
    } as unknown as JwtService;
    const mailer = fakeMailer();
    const sut = new AuthService(
      userSvc as any,
      userRepo,
      sessionRepo,
      jwt,
      'access-secret',
      'refresh-secret',
      '15m',
      '30d',
      repoStub<RoleMembership>([]),
      mailer, // 10th: mailer
      'http://test.local', // 11th: webBaseUrl
    );
    return { sut, userSvc, sessionRepo, userRepo, jwt, mailer };
  }

  it('issues tokens + user summary on correct credentials', async () => {
    const { sut, userSvc, sessionRepo } = build();
    userSvc.user = u;

    const out = await sut.login({
      emailOrUserName: 'a@b',
      password: 'right-password',
    });

    expect(out.response.accessToken).toMatch(/^signed:/);
    expect(out.refreshToken).toMatch(/^signed:/);
    expect(out.refreshMaxAgeMs).toBeGreaterThan(0);
    expect(out.response.user).toEqual({
      userId: 'u1',
      emailOrUserName: 'a@b',
      name: 'A',
      preferredLanguage: undefined,
      preferredTheme: undefined,
      isAccountActive: true,
    });
    expect(sessionRepo.rows.length).toBe(1);
  });

  it('throws Unauthorized when user not found', async () => {
    const { sut, userSvc } = build();
    userSvc.user = null;
    await expect(sut.login({ emailOrUserName: 'no@b', password: 'x' })).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('runs a dummy bcrypt.compare for unknown emails (M6 timing-leak fix)', async () => {
    const { sut, userSvc } = build();
    userSvc.user = null;
    fakeBcrypt.compare.mockClear();
    await expect(sut.login({ emailOrUserName: 'nobody@x.test', password: 'p' })).rejects.toBeInstanceOf(UnauthorizedException);
    // The constant-time guard must still invoke compare so timing matches the
    // wrong-password path (which also calls compare exactly once).
    expect(fakeBcrypt.compare).toHaveBeenCalledTimes(1);
    expect(fakeBcrypt.compare).toHaveBeenCalledWith('p', expect.stringMatching(/^\$2[aby]\$12\$/));
  });

  it('runs a dummy bcrypt.compare when the user exists but has no password (OAuth-only account)', async () => {
    const { sut, userSvc } = build();
    userSvc.user = { ...u, hashedPassword: undefined } as User;
    fakeBcrypt.compare.mockClear();
    await expect(sut.login({ emailOrUserName: 'a@b', password: 'p' })).rejects.toBeInstanceOf(UnauthorizedException);
    expect(fakeBcrypt.compare).toHaveBeenCalledTimes(1);
  });

  it('throws Unauthorized when password mismatches', async () => {
    const { sut, userSvc } = build();
    userSvc.user = u;
    await expect(sut.login({ emailOrUserName: 'a@b', password: 'wrong' })).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('throws Unauthorized when user has no hashedPassword (OAuth-only)', async () => {
    const { sut, userSvc } = build();
    userSvc.user = { ...u, hashedPassword: undefined };
    await expect(sut.login({ emailOrUserName: 'a@b', password: 'right-password' })).rejects.toBeInstanceOf(UnauthorizedException);
  });
});

describe('AuthService.refresh', () => {
  const u: User = {
    userId: 'u1',
    emailOrUserName: 'a@b',
    name: 'A',
    hashedPassword: 'unused',
    tokenVersion: 0,
    isAccountActive: true,
  } as User;

  beforeEach(() => {
    fakeBcrypt.compare.mockReset();
    fakeBcrypt.hash.mockReset();
    fakeBcrypt.compare.mockImplementation(async (plain: string, hash: string) => hash === `bc(${plain})`);
    fakeBcrypt.hash.mockImplementation(async (plain: string) => `bc(${plain})`);
  });

  function build(sessionRows: RefreshTokenSession[] = []) {
    const userSvc = new FakeUserService();
    userSvc.user = u;
    const sessionRepo = repoStub<RefreshTokenSession>(sessionRows);
    const userRepo = repoStub<User>([u]);
    const jwt = {
      signAsync: jest.fn(async () => 'new-token'),
    } as unknown as JwtService;
    const mailer = fakeMailer();
    const sut = new AuthService(
      userSvc as any,
      userRepo,
      sessionRepo,
      jwt,
      'access',
      'refresh',
      '15m',
      '30d',
      repoStub<RoleMembership>([]),
      mailer, // 10th: mailer
      'http://test.local', // 11th: webBaseUrl
    );
    return { sut, sessionRepo, mailer };
  }

  it('rotates session when jti matches a stored hash', async () => {
    const session = {
      refreshTokenSessionId: 's1',
      jtiSha256: hashJti('theJti'),
      user: { userId: 'u1' },
    } as RefreshTokenSession;
    const { sut, sessionRepo } = build([session]);

    const out = await sut.refresh({ sub: 'u1', jti: 'theJti' });

    expect(out.response.accessToken).toBe('new-token');
    expect(out.refreshToken).toBe('new-token');
    expect(sessionRepo.delete).toHaveBeenCalledWith({
      refreshTokenSessionId: 's1',
    });
  });

  it('only one of two concurrent refreshes of the same token succeeds (M3)', async () => {
    const session = {
      refreshTokenSessionId: 's1',
      jtiSha256: hashJti('theJti'),
      user: { userId: 'u1' },
    } as RefreshTokenSession;
    const { sut } = build([session]);

    const [a, b] = await Promise.allSettled([sut.refresh({ sub: 'u1', jti: 'theJti' }), sut.refresh({ sub: 'u1', jti: 'theJti' })]);

    const fulfilled = [a, b].filter((r) => r.status === 'fulfilled');
    const rejected = [a, b].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(UnauthorizedException);
  });

  it('throws Unauthorized when no session matches', async () => {
    const session = {
      refreshTokenSessionId: 's1',
      jtiSha256: hashJti('otherJti'),
      user: { userId: 'u1' },
    } as RefreshTokenSession;
    const { sut } = build([session]);
    await expect(sut.refresh({ sub: 'u1', jti: 'theJti' })).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('throws Unauthorized when user is missing/inactive', async () => {
    const userSvc = new FakeUserService();
    userSvc.user = null;
    const sessionRepo = repoStub<RefreshTokenSession>([]);
    const userRepo = repoStub<User>([]);
    const jwt = {
      signAsync: jest.fn(async () => 'x'),
    } as unknown as JwtService;
    const sut = new AuthService(
      userSvc as any,
      userRepo,
      sessionRepo,
      jwt,
      'a',
      'r',
      '15m',
      '30d',
      repoStub<RoleMembership>([]),
      fakeMailer(), // 10th: mailer
      'http://test.local', // 11th: webBaseUrl
    );
    await expect(sut.refresh({ sub: 'u1', jti: 'theJti' })).rejects.toBeInstanceOf(UnauthorizedException);
  });
});

describe('AuthService.logout', () => {
  beforeEach(() => {
    fakeBcrypt.compare.mockReset();
    fakeBcrypt.compare.mockImplementation(async (plain: string, hash: string) => hash === `bc(${plain})`);
  });

  it('deletes the matched session row', async () => {
    const session = {
      refreshTokenSessionId: 's1',
      jtiSha256: hashJti('theJti'),
      user: { userId: 'u1' },
    } as RefreshTokenSession;
    const sessionRepo = repoStub<RefreshTokenSession>([session]);
    const sut = new AuthService(
      new FakeUserService() as any,
      repoStub<User>([]),
      sessionRepo,
      { signAsync: jest.fn() } as unknown as JwtService,
      'a',
      'r',
      '15m',
      '30d',
      repoStub<RoleMembership>([]),
      fakeMailer(), // 10th: mailer
      'http://test.local', // 11th: webBaseUrl
    );

    await sut.logout({ sub: 'u1', jti: 'theJti' });

    expect(sessionRepo.delete).toHaveBeenCalledWith({
      refreshTokenSessionId: 's1',
    });
  });

  it('is a no-op when no session matches (idempotent)', async () => {
    const session = {
      refreshTokenSessionId: 's1',
      jtiSha256: hashJti('other'),
      user: { userId: 'u1' },
    } as RefreshTokenSession;
    const sessionRepo = repoStub<RefreshTokenSession>([session]);
    const sut = new AuthService(
      new FakeUserService() as any,
      repoStub<User>([]),
      sessionRepo,
      { signAsync: jest.fn() } as unknown as JwtService,
      'a',
      'r',
      '15m',
      '30d',
      repoStub<RoleMembership>([]),
      fakeMailer(), // 10th: mailer
      'http://test.local', // 11th: webBaseUrl
    );

    await expect(sut.logout({ sub: 'u1', jti: 'theJti' })).resolves.toBeUndefined();
    expect(sessionRepo.delete).not.toHaveBeenCalled();
  });
});

describe('AuthService.changePassword', () => {
  beforeEach(() => {
    fakeBcrypt.compare.mockReset();
    fakeBcrypt.hash.mockReset();
    fakeBcrypt.compare.mockImplementation(async (plain: string, hash: string) => hash === `bc(${plain})`);
    fakeBcrypt.hash.mockImplementation(async (plain: string) => `bc(${plain})`);
  });

  const u: User = {
    userId: 'u1',
    emailOrUserName: 'a@b',
    name: 'A',
    hashedPassword: 'bc(old-pw)',
    tokenVersion: 3,
    isAccountActive: true,
  } as User;

  it('updates hashedPassword, bumps tokenVersion, deletes sessions', async () => {
    const userSvc = new FakeUserService();
    userSvc.user = u;
    const userRepo = repoStub<User>([u]);
    const sessionRepo = repoStub<RefreshTokenSession>([]);
    const sut = new AuthService(
      userSvc as any,
      userRepo,
      sessionRepo,
      { signAsync: jest.fn() } as unknown as JwtService,
      'a',
      'r',
      '15m',
      '30d',
      repoStub<RoleMembership>([]),
      fakeMailer(), // 10th: mailer
      'http://test.local', // 11th: webBaseUrl
    );

    await sut.changePassword('u1', {
      oldPassword: 'old-pw',
      newPassword: 'correct-horse-battery-staple-92',
    });

    expect(userRepo.update).toHaveBeenCalledWith({ userId: 'u1' }, { hashedPassword: 'bc(correct-horse-battery-staple-92)', tokenVersion: 4 });
    expect(sessionRepo.deleteQueryBuilder.where).toHaveBeenCalledWith('"userId" = :userId', { userId: 'u1' });
    expect(sessionRepo.deleteQueryBuilder.execute).toHaveBeenCalled();
  });

  it('throws BadRequest when new password is too weak (zxcvbn gate, R-6.3)', async () => {
    const userSvc = new FakeUserService();
    userSvc.user = u;
    const userRepo = repoStub<User>([u]);
    const sut = new AuthService(
      userSvc as any,
      userRepo,
      repoStub<RefreshTokenSession>([]),
      { signAsync: jest.fn() } as unknown as JwtService,
      'a',
      'r',
      '15m',
      '30d',
      repoStub<RoleMembership>([]),
      fakeMailer(), // 10th: mailer
      'http://test.local', // 11th: webBaseUrl
    );
    // Correct old password, but the new password is trivially guessable: the
    // gate must reject it AFTER the old-password check and BEFORE any write.
    await expect(
      sut.changePassword('u1', { oldPassword: 'old-pw', newPassword: 'password1234' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(userRepo.update).not.toHaveBeenCalled();
  });

  it('throws Unauthorized when old password mismatches', async () => {
    const userSvc = new FakeUserService();
    userSvc.user = u;
    const sut = new AuthService(
      userSvc as any,
      repoStub<User>([u]),
      repoStub<RefreshTokenSession>([]),
      { signAsync: jest.fn() } as unknown as JwtService,
      'a',
      'r',
      '15m',
      '30d',
      repoStub<RoleMembership>([]),
      fakeMailer(), // 10th: mailer
      'http://test.local', // 11th: webBaseUrl
    );
    await expect(sut.changePassword('u1', { oldPassword: 'wrong', newPassword: 'new-pw' })).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('throws Unauthorized when user not found/inactive', async () => {
    const userSvc = new FakeUserService();
    userSvc.user = null;
    const sut = new AuthService(
      userSvc as any,
      repoStub<User>([]),
      repoStub<RefreshTokenSession>([]),
      { signAsync: jest.fn() } as unknown as JwtService,
      'a',
      'r',
      '15m',
      '30d',
      repoStub<RoleMembership>([]),
      fakeMailer(), // 10th: mailer
      'http://test.local', // 11th: webBaseUrl
    );
    await expect(sut.changePassword('u1', { oldPassword: 'x', newPassword: 'new-pw' })).rejects.toBeInstanceOf(UnauthorizedException);
  });
});

describe('AuthService.requestPasswordReset', () => {
  beforeEach(() => {
    fakeBcrypt.compare.mockReset();
    fakeBcrypt.hash.mockReset();
    fakeBcrypt.hash.mockImplementation(async (plain: string) => `bc(${plain})`);
  });

  function build() {
    const userSvc = new FakeUserService();
    const sessionRepo = repoStub<RefreshTokenSession>([]);
    const userRepo = repoStub<User>([]);
    const jwt = {
      signAsync: jest.fn(async () => 'tok'),
    } as unknown as JwtService;
    const mailer = fakeMailer();
    const sut = new AuthService(userSvc as any, userRepo, sessionRepo, jwt, 'access', 'refresh', '15m', '30d', repoStub<RoleMembership>([]), mailer, 'http://test.local');
    return { sut, userSvc, userRepo, mailer };
  }

  it('is silent when no user matches the identifier', async () => {
    const { sut, userSvc, userRepo, mailer } = build();
    userSvc.user = null;

    await sut.requestPasswordReset({ emailOrUserName: 'nobody@example.com' });

    expect(mailer.send).not.toHaveBeenCalled();
    expect(userRepo.update).not.toHaveBeenCalled();
  });

  it('is silent when the user exists but is inactive (findActiveByEmail returns null)', async () => {
    const { sut, userSvc, userRepo, mailer } = build();
    userSvc.user = null; // findActiveByEmail filters inactive → returns null

    await sut.requestPasswordReset({ emailOrUserName: 'inactive@example.com' });

    expect(mailer.send).not.toHaveBeenCalled();
    expect(userRepo.update).not.toHaveBeenCalled();
  });

  it('happy path: hashes a UUID token, sets a 1h expiry, persists, and sends one email', async () => {
    const { sut, userSvc, userRepo, mailer } = build();
    userSvc.user = {
      userId: 'u1',
      emailOrUserName: 'a@b',
      name: 'A',
      tokenVersion: 0,
      isAccountActive: true,
    } as User;

    const before = Date.now();
    await sut.requestPasswordReset({ emailOrUserName: 'a@b' });
    const after = Date.now();

    // bcrypt.hash called once with a UUID-shaped plaintext and the standard rounds
    expect(fakeBcrypt.hash).toHaveBeenCalledTimes(1);
    const [hashedPlaintext, hashedRounds] = fakeBcrypt.hash.mock.calls[0];
    expect(hashedPlaintext).toMatch(/^[0-9a-f-]{36}$/);
    expect(hashedRounds).toBe(12);

    // userRepo.update called once with the right where + payload shape
    expect(userRepo.update).toHaveBeenCalledTimes(1);
    const [where, payload] = (userRepo.update as jest.Mock).mock.calls[0];
    expect(where).toEqual({ userId: 'u1' });
    expect(payload.passwordResetCodeHash).toBe(`bc(${hashedPlaintext})`);
    expect(payload.passwordResetCodeExpiresAt).toBeInstanceOf(Date);
    const expiryMs = (payload.passwordResetCodeExpiresAt as Date).getTime();
    expect(expiryMs).toBeGreaterThanOrEqual(before + 60 * 60 * 1000);
    expect(expiryMs).toBeLessThanOrEqual(after + 60 * 60 * 1000);

    // mailer called exactly once
    expect(mailer.send).toHaveBeenCalledTimes(1);
  });

  it('supersedes any previous outstanding token via a single userRepo.update (no insert)', async () => {
    const { sut, userSvc, userRepo } = build();
    userSvc.user = {
      userId: 'u1',
      emailOrUserName: 'a@b',
      name: 'A',
      tokenVersion: 0,
      isAccountActive: true,
      passwordResetCodeHash: 'bc(old-uuid)',
      passwordResetCodeExpiresAt: new Date(Date.now() + 1000),
    } as User;

    await sut.requestPasswordReset({ emailOrUserName: 'a@b' });

    expect(userRepo.update).toHaveBeenCalledTimes(1);
    const payload = (userRepo.update as jest.Mock).mock.calls[0][1];
    expect(payload.passwordResetCodeHash).not.toBe('bc(old-uuid)');
    expect(payload.passwordResetCodeHash).toMatch(/^bc\([0-9a-f-]{36}\)$/);
    expect(userRepo.save).not.toHaveBeenCalled(); // no insert into a separate table
  });

  it('email body contains WEB_BASE_URL + ${userId}.${plaintext} link with a UUID-shaped token', async () => {
    const { sut, userSvc, mailer } = build();
    userSvc.user = {
      userId: 'u1',
      emailOrUserName: 'a@b',
      name: 'A',
      tokenVersion: 0,
      isAccountActive: true,
    } as User;

    await sut.requestPasswordReset({ emailOrUserName: 'a@b' });

    const [params] = mailer.send.mock.calls[0];
    expect(params.to).toBe('a@b');
    expect(params.subject).toContain('Reset');
    expect(params.body).toMatch(/http:\/\/test\.local\/reset\?token=u1\.[0-9a-f-]{36}/);
    expect(params.body).toContain('expires in 1 hour');
  });
});

describe('AuthService.confirmPasswordReset (rejections)', () => {
  beforeEach(() => {
    fakeBcrypt.compare.mockReset();
    fakeBcrypt.hash.mockReset();
    fakeBcrypt.compare.mockImplementation(async (plain: string, hash: string) => hash === `bc(${plain})`);
    fakeBcrypt.hash.mockImplementation(async (plain: string) => `bc(${plain})`);
  });

  function build() {
    const userSvc = new FakeUserService();
    const sessionRepo = repoStub<RefreshTokenSession>([]);
    const userRepo = repoStub<User>([]);
    const jwt = {
      signAsync: jest.fn(async () => 'tok'),
    } as unknown as JwtService;
    const mailer = fakeMailer();
    const sut = new AuthService(userSvc as any, userRepo, sessionRepo, jwt, 'access', 'refresh', '15m', '30d', repoStub<RoleMembership>([]), mailer, 'http://test.local');
    return { sut, userSvc, userRepo, sessionRepo, mailer };
  }

  function activeUserWithLiveToken(): User {
    return {
      userId: 'u1',
      emailOrUserName: 'a@b',
      name: 'A',
      tokenVersion: 0,
      isAccountActive: true,
      passwordResetCodeHash: 'bc(real-uuid)',
      passwordResetCodeExpiresAt: new Date(Date.now() + 60 * 1000),
    } as User;
  }

  it('rejects empty token', async () => {
    const { sut } = build();
    await expect(sut.confirmPasswordReset({ token: '', newPassword: 'newpass12' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects token without a dot separator', async () => {
    const { sut } = build();
    await expect(sut.confirmPasswordReset({ token: 'abcdef', newPassword: 'newpass12' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects when the userId in the token does not resolve', async () => {
    const { sut, userSvc } = build();
    userSvc.user = null;
    await expect(
      sut.confirmPasswordReset({
        token: 'unknown.real-uuid',
        newPassword: 'newpass12',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects when the user has no outstanding hash (never requested)', async () => {
    const { sut, userSvc } = build();
    userSvc.user = {
      ...activeUserWithLiveToken(),
      passwordResetCodeHash: undefined,
    };
    await expect(
      sut.confirmPasswordReset({
        token: 'u1.real-uuid',
        newPassword: 'newpass12',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects when the user has no expiry recorded', async () => {
    const { sut, userSvc } = build();
    userSvc.user = {
      ...activeUserWithLiveToken(),
      passwordResetCodeExpiresAt: undefined,
    };
    await expect(
      sut.confirmPasswordReset({
        token: 'u1.real-uuid',
        newPassword: 'newpass12',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects when the token has expired', async () => {
    const { sut, userSvc } = build();
    userSvc.user = {
      ...activeUserWithLiveToken(),
      passwordResetCodeExpiresAt: new Date(Date.now() - 1000),
    };
    await expect(
      sut.confirmPasswordReset({
        token: 'u1.real-uuid',
        newPassword: 'newpass12',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects when bcrypt compare fails (wrong token)', async () => {
    const { sut, userSvc } = build();
    userSvc.user = activeUserWithLiveToken();
    await expect(
      sut.confirmPasswordReset({
        token: 'u1.wrong-uuid',
        newPassword: 'newpass12',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('AuthService.confirmPasswordReset (happy path)', () => {
  beforeEach(() => {
    fakeBcrypt.compare.mockReset();
    fakeBcrypt.hash.mockReset();
    fakeBcrypt.compare.mockImplementation(async (plain: string, hash: string) => hash === `bc(${plain})`);
    fakeBcrypt.hash.mockImplementation(async (plain: string) => `bc(${plain})`);
  });

  function build() {
    const userSvc = new FakeUserService();
    const sessionRepo = repoStub<RefreshTokenSession>([]);
    const userRepo = repoStub<User>([]);
    const jwt = {
      signAsync: jest.fn(async () => 'tok'),
    } as unknown as JwtService;
    const mailer = fakeMailer();
    const sut = new AuthService(userSvc as any, userRepo, sessionRepo, jwt, 'access', 'refresh', '15m', '30d', repoStub<RoleMembership>([]), mailer, 'http://test.local');
    return { sut, userSvc, userRepo, sessionRepo, mailer };
  }

  it('writes the new password, bumps tokenVersion, clears reset cols, and deletes all sessions', async () => {
    const { sut, userSvc, userRepo, sessionRepo } = build();
    userSvc.user = {
      userId: 'u1',
      emailOrUserName: 'a@b',
      name: 'A',
      tokenVersion: 7,
      isAccountActive: true,
      passwordResetCodeHash: 'bc(real-uuid)',
      passwordResetCodeExpiresAt: new Date(Date.now() + 60 * 1000),
    } as User;

    await sut.confirmPasswordReset({
      token: 'u1.real-uuid',
      newPassword: 'correct-horse-battery-staple-92',
    });

    // bcrypt.compare called once with the plaintext UUID and the stored hash
    expect(fakeBcrypt.compare).toHaveBeenCalledWith('real-uuid', 'bc(real-uuid)');
    // bcrypt.hash called once for the new password with the standard rounds
    expect(fakeBcrypt.hash).toHaveBeenCalledWith('correct-horse-battery-staple-92', 12);

    // exactly one userRepo.update with the four expected fields
    expect(userRepo.update).toHaveBeenCalledTimes(1);
    const [where, payload] = (userRepo.update as jest.Mock).mock.calls[0];
    expect(where).toEqual({ userId: 'u1' });
    expect(payload.hashedPassword).toBe('bc(correct-horse-battery-staple-92)');
    expect(payload.tokenVersion).toBe(8);
    expect(payload.passwordResetCodeHash).toBeNull();
    expect(payload.passwordResetCodeExpiresAt).toBeNull();

    // all refresh sessions for this user are deleted
    expect(sessionRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
    expect(sessionRepo.deleteQueryBuilder.where).toHaveBeenCalledWith('"userId" = :userId', { userId: 'u1' });
    expect(sessionRepo.deleteQueryBuilder.execute).toHaveBeenCalledTimes(1);
  });
});

describe('AuthService.updateProfile / getProfile / getUserAccess', () => {
  const u: User = {
    userId: 'u1',
    emailOrUserName: 'a@b',
    name: 'A',
    isAccountActive: true,
    tokenVersion: 0,
  } as User;

  function build() {
    const userSvc = new FakeUserService();
    userSvc.user = u;
    const userRepo = repoStub<User>([u]);
    const sessionRepo = repoStub<RefreshTokenSession>([]);
    const mailer = fakeMailer();
    const sut = new AuthService(
      userSvc as any,
      userRepo,
      sessionRepo,
      { signAsync: jest.fn() } as unknown as JwtService,
      'a',
      'r',
      '15m',
      '30d',
      repoStub<RoleMembership>([]),
      mailer, // 10th: mailer
      'http://test.local', // 11th: webBaseUrl
    );
    return { sut, userSvc, userRepo, mailer };
  }

  it('updateProfile patches the row and returns updated summary', async () => {
    const { sut, userSvc, userRepo } = build();
    // After update, the user-service lookup should see the patch.
    userSvc.user = { ...u, name: 'A2', preferredTheme: 'dark' };

    const out = await sut.updateProfile('u1', {
      name: 'A2',
      preferredTheme: 'dark',
    });

    expect(userRepo.update).toHaveBeenCalledWith({ userId: 'u1' }, { name: 'A2', preferredTheme: 'dark' });
    expect(out.name).toBe('A2');
    expect(out.preferredTheme).toBe('dark');
  });

  it('getProfile returns user + memberships', async () => {
    const { sut, userSvc } = build();
    // Stub computeUserPermissions on the fake (or just spy)
    const memberships = [
      {
        roleMembershipId: 'm1',
        roleId: 'r1',
        userId: 'u1',
        organizationId: 'org-A',
        isActive: true,
      } as any,
      {
        roleMembershipId: 'm2',
        roleId: 'r-platform',
        userId: 'u1',
        organizationId: undefined,
        isActive: true,
      } as any,
    ];
    userSvc.user = u;
    (sut as any).membershipReadRepoForProfile = {
      find: jest.fn(async () => memberships),
    };
    // The service uses an injected membershipReadRepo; override below for assertion clarity.
    jest.spyOn(sut as any, 'loadMembershipsForProfile').mockResolvedValue(memberships);

    const out = await sut.getProfile('u1');

    expect(out.user.userId).toBe('u1');
    expect(out.memberships).toHaveLength(2);
    expect(out.memberships[0].roleMembershipId).toBe('m1');
    expect(out.memberships[1].organizationId).toBeNull(); // undefined is normalized to null on the DTO
  });

  it('getUserAccess returns the userPermissions shape', async () => {
    const { sut, userSvc } = build();
    userSvc.user = u;
    (userSvc as any).computeUserPermissions = jest.fn(async () => [{ organizationId: 'org-A', permissions: ['FLOW_READ'] }]);

    const out = await sut.getUserAccess('u1');

    expect(out.userPermissions).toEqual([{ organizationId: 'org-A', permissions: ['FLOW_READ'] }]);
  });

  it('loadMembershipsForProfile queries via QueryBuilder carrying the @cross-org: marker', async () => {
    // Builds a custom membership repo whose createQueryBuilder records .comment() calls.
    const recordedComments: string[] = [];
    const rows: RoleMembership[] = [{ roleMembershipId: 'm1', userId: 'u1', organizationId: 'org-A', isActive: true } as any];
    const qb: any = {
      comment: jest.fn((c: string) => {
        recordedComments.push(c);
        return qb;
      }),
      where: jest.fn(() => qb),
      andWhere: jest.fn(() => qb),
      getMany: jest.fn(async () => rows),
    };
    const membershipRepo = { createQueryBuilder: jest.fn(() => qb) } as unknown as Repository<RoleMembership>;
    const sut = new AuthService(new FakeUserService() as any, repoStub<User>([u]), repoStub<RefreshTokenSession>([]), { signAsync: jest.fn() } as unknown as JwtService, 'a', 'r', '15m', '30d', membershipRepo, fakeMailer(), 'http://test.local');

    const out = await (sut as any).loadMembershipsForProfile('u1');

    expect(membershipRepo.createQueryBuilder).toHaveBeenCalled();
    expect(recordedComments.some((c) => /@cross-org:/i.test(c))).toBe(true);
    expect(out).toEqual(rows);
  });
});
