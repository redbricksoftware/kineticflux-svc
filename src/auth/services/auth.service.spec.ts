import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { LocalThrottleCounters } from '../../shared/localThrottleCounters.js';
import type { ThrottlerRedisStorage } from '../../shared/throttlerRedisStorage.js';
import { JwtService } from '@nestjs/jwt';
import { PermissionENUM, RefreshTokenSession, RoleMembership, User } from '@kineticflux/shared-dto';
import { createHash } from 'node:crypto';
import { Repository } from 'typeorm';
import { jest as jestEsm } from '@jest/globals';
import type { UserPermissionEntryDTO } from '@kineticflux/shared-dto';
import type { UserService } from './user.service.js';

// Mirror auth.service.ts's hashJti — sha256 hex of the JTI used as the
// indexed lookup key for refresh sessions.
const hashJti = (jti: string) => createHash('sha256').update(jti).digest('hex');

const TEST_PWHASH = '$2b$10$abcdefghijklmnopqrstuuRzWZcCk6gPN8qD4x.KFLZqJxcRdTmHa'; // bcrypt('right-password', 10) — below PASSWORD_HASH_TARGET_ROUNDS (12)
// SVC-TEST-002: a second fixture already AT the target cost, so the "no
// rehash needed" branch has a real hash to exercise (not a real bcrypt
// output — compare() below is mocked, so only the embedded `$2b$12$` cost
// field, which the real bcrypt.getRounds parses, needs to be genuine).
const AT_TARGET_PWHASH = '$2b$12$xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx';

const fakeBcrypt = {
  compare: jest.fn((plain: string, hash: string) => Promise.resolve(plain === 'right-password' && (hash === TEST_PWHASH || hash === AT_TARGET_PWHASH))),
  hash: jest.fn((plain: string) => Promise.resolve(`hashed:${plain}`)),
  // SVC-TEST-002: the mock previously exposed only compare/hash, NOT
  // getRounds — so bcrypt.getRounds(user.hashedPassword) in login() threw a
  // TypeError in-test, silently caught by the best-effort try/catch, and the
  // cost-upgrade branch (bcrypt.hash + userRepo.update) was NEVER reached by
  // any test despite TEST_PWHASH being below target. Mirror real bcrypt's
  // getRounds: parse the cost field embedded in the standard hash format
  // `$2b$<cost>$...`.
  getRounds: jest.fn((hash: string) => {
    const cost = hash.split('$')[2];
    return Number.parseInt(cost, 10);
  }),
};
jestEsm.unstable_mockModule('bcrypt', () => ({
  compare: fakeBcrypt.compare,
  hash: fakeBcrypt.hash,
  getRounds: fakeBcrypt.getRounds,
}));

const { AuthService } = await import('./auth.service.js');

/** The counting rules of the real one, without Redis. */
function fakeCounts(): ThrottlerRedisStorage {
  const counters = new LocalThrottleCounters();
  return {
    increment: (key: string, ttl: number, limit: number, block: number) => Promise.resolve(counters.hit(key, ttl, limit, block)),
    takeBack: (key: string) => Promise.resolve(counters.takeBack(key)),
  } as unknown as ThrottlerRedisStorage;
}

function fakeMailer(): { delivers: boolean; send: jest.Mock; sendTemplate: jest.Mock } {
  // sendTemplate is part of the MailService abstract contract (svc/src/mail/mail.service.ts)
  // but auth.service.ts only ever calls send() (password reset) — stubbed here purely to satisfy the type.
  return { delivers: true, send: jest.fn(() => Promise.resolve(undefined)), sendTemplate: jest.fn(() => Promise.resolve(undefined)) };
}

/**
 * Drain the microtask queue. requestPasswordReset now dispatches the token
 * persist + email send FIRE-AND-FORGET (not awaited) so the request path is
 * wall-clock equivalent for known/unknown users (anti-enumeration). The
 * dispatch chain is two resolved-promise turns (userRepo.update → mailer.send),
 * so a couple of macrotask ticks let it settle before we assert on it.
 */
async function flushAsyncDispatch(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/**
 * Return the `argIndex`-th argument of the `callIndex`-th call to a `jest.Mock`,
 * typed as the caller-declared shape — avoids the `no-unsafe-member-access`
 * cascade from reading `mock.calls[0][0].field` (calls is `any[][]`).
 */
function callArg<T>(fn: jest.Mock, argIndex = 0, callIndex = 0): T {
  const call = fn.mock.calls[callIndex] as unknown[] | undefined;
  if (!call) throw new Error(`callArg: mock has no call at index ${callIndex}`);
  return call[argIndex] as T;
}

class FakeUserService {
  user: User | null = null;
  findActiveByEmail(): Promise<User | null> {
    return Promise.resolve(this.user);
  }
  findActiveById(): Promise<User | null> {
    return Promise.resolve(this.user);
  }
  computeUserPermissions(): Promise<unknown[]> {
    return Promise.resolve([]);
  }
}

type WhereClause = Record<string, unknown>;

type RepoStub<T extends object> = Repository<T> & {
  rows: T[];
  deleteQueryBuilder: { execute: jest.Mock; where: jest.Mock };
  findOne: jest.Mock;
  find: jest.Mock;
  save: jest.Mock;
  create: jest.Mock;
  delete: jest.Mock;
  update: jest.Mock;
  createQueryBuilder: jest.Mock;
};

function repoStub<T extends object>(rows: T[]): RepoStub<T> {
  // Match top-level fields with strict equality and one level of nested
  // object fields with shallow equality, mirroring TypeORM's `where`
  // semantics for relation predicates like `{ user: { userId } }`.
  const asRec = (r: T): Record<string, unknown> => r as Record<string, unknown>;
  const matches = (row: Record<string, unknown>, where: WhereClause): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (v !== null && typeof v === 'object') {
        const nested = row[k] as Record<string, unknown> | undefined;
        return Object.entries(v as Record<string, unknown>).every(([k2, v2]) => nested?.[k2] === v2);
      }
      return row[k] === v;
    });
  // For the links whose mail is on its way, which are not in a repository (pendingPasswordLinks.ts).
  let id = 0;
  const query = jest.fn((sql: string, _params: unknown[]) => Promise.resolve(sql.startsWith('INSERT INTO "password_link_codes_pending"') ? [{ id: String(++id) }] : []));
  const dqb = {
    execute: jest.fn(() => Promise.resolve({ affected: 0, raw: [] })),
    where: jest.fn(),
    andWhere: jest.fn(),
    from: jest.fn(),
  };
  dqb.where.mockImplementation(() => dqb);
  dqb.andWhere.mockImplementation(() => dqb);
  dqb.from.mockImplementation(() => dqb);
  const out = {
    rows,
    deleteQueryBuilder: dqb,
    findOne: jest.fn((opts: { where: WhereClause }) => Promise.resolve(rows.find((r) => matches(asRec(r), opts.where)) ?? null)),
    find: jest.fn(() => Promise.resolve(rows)),
    save: jest.fn((entity: T) => {
      rows.push(entity);
      return Promise.resolve(entity);
    }),
    create: jest.fn((dto: Partial<T>) => ({ standardFields: { createdDate: new Date() }, ...dto })),
    // Row-aware delete so the M3 "only one of two concurrent refreshes wins"
    // contract is exercised: the first delete of a matching row removes it and
    // reports affected:1; a second concurrent delete of the now-gone row reports
    // affected:0. A delete with no `where` (or no match) reports affected:0.
    delete: jest.fn((where?: WhereClause) => {
      if (!where) return Promise.resolve({ affected: 0 });
      const before = rows.length;
      for (let i = rows.length - 1; i >= 0; i--) {
        if (matches(asRec(rows[i]), where)) rows.splice(i, 1);
      }
      return Promise.resolve({ affected: before - rows.length });
    }),
    // Row-aware where a test has the row, for the same contract as `delete`.
    update: jest.fn((where: WhereClause, patch: object) => {
      if (!('refreshTokenSessionId' in where)) return Promise.resolve({ affected: 1 });
      const hit = rows.filter((r) => matches(asRec(r), where));
      hit.forEach((r) => (rows[rows.indexOf(r)] = { ...r, ...patch }));
      return Promise.resolve({ affected: hit.length });
    }),
    // Chained query builder for `repo.createQueryBuilder().delete().where(...).execute()`
    createQueryBuilder: jest.fn(() => ({ delete: jest.fn(() => dqb) })),
    // Inside a transaction the stubs are used as they are.
    manager: { query, transaction: (work: (em: unknown) => unknown) => Promise.resolve(work({ query, withRepository: (repo: unknown) => repo })) },
  };
  return out as unknown as RepoStub<T>;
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

  /** `stored`: the row in the writer database, if it is no longer what the sign-in has read. */
  function build(stored: User = u) {
    const userSvc = new FakeUserService();
    const sessionRepo = repoStub<RefreshTokenSession>([]);
    const userRepo = repoStub<User>([stored]);
    const jwt = {
      signAsync: jest.fn((payload: object, opts?: { secret?: string }) => Promise.resolve(`signed:${JSON.stringify(payload)}:${opts?.secret}`)),
    } as unknown as JwtService;
    const mailer = fakeMailer();
    const sut = new AuthService(
      userSvc as unknown as UserService,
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
      fakeCounts(),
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

  // svc-911-02: a set-password link, a reset or a closed account ends all sessions
  // while bcrypt compares the password; the session of this sign-in must not survive it.
  it.each([
    ['its password was taken away', { hashedPassword: undefined, tokenVersion: 1 }],
    ['the account was closed', { isAccountActive: false }],
  ])('opens no session if meanwhile %s', async (_what, change) => {
    const { sut, userSvc, sessionRepo, userRepo } = build({ ...u, ...change });
    userSvc.user = u;
    await expect(sut.login({ emailOrUserName: 'a@b', password: 'right-password' })).rejects.toBeInstanceOf(UnauthorizedException);
    expect(sessionRepo.rows).toEqual([]);
    // Without the lock the change could come between this check and the new session.
    expect(userRepo.findOne).toHaveBeenCalledWith({ where: { userId: 'u1', isAccountActive: true }, lock: { mode: 'pessimistic_read' } });
  });

  // SVC-TEST-002: the security-relevant cost-upgrade-on-login path (svc-M2).
  describe('bcrypt cost-upgrade on login (svc-M2 / SVC-TEST-002)', () => {
    it('upgrades a below-target bcrypt cost hash on successful login', async () => {
      const { sut, userSvc, userRepo } = build();
      userSvc.user = u; // TEST_PWHASH is cost 10; target is 12.

      await sut.login({ emailOrUserName: 'a@b', password: 'right-password' });

      expect(fakeBcrypt.getRounds).toHaveBeenCalledWith(TEST_PWHASH);
      expect(fakeBcrypt.hash).toHaveBeenCalledWith('right-password', 12);
      expect(userRepo.update).toHaveBeenCalledWith({ userId: 'u1', hashedPassword: TEST_PWHASH }, { hashedPassword: 'hashed:right-password' });
    });

    it('does NOT rehash when the stored cost already meets the target', async () => {
      const { sut, userSvc, userRepo } = build();
      userSvc.user = { ...u, hashedPassword: AT_TARGET_PWHASH };

      await sut.login({ emailOrUserName: 'a@b', password: 'right-password' });

      expect(fakeBcrypt.getRounds).toHaveBeenCalledWith(AT_TARGET_PWHASH);
      expect(userRepo.update).not.toHaveBeenCalled();
    });

    it('does not block login when the rehash bookkeeping throws (best-effort, non-fatal)', async () => {
      const { sut, userSvc, userRepo } = build();
      userSvc.user = u;
      fakeBcrypt.getRounds.mockImplementationOnce(() => {
        throw new Error('boom');
      });

      const out = await sut.login({ emailOrUserName: 'a@b', password: 'right-password' });

      expect(out.response.accessToken).toMatch(/^signed:/);
      expect(userRepo.update).not.toHaveBeenCalled();
    });
  });

  it('runs a dummy bcrypt.compare for unknown emails (M6 timing-leak fix)', async () => {
    // svc-08-F4: the security invariant is that the unknown-user and wrong-password
    // branches both invoke bcrypt.compare exactly once, so they are timing-equivalent.
    // We can't assert wall-clock equivalence in a unit test, but we do assert the
    // structural invariant: same call count and same cost factor on the dummy hash.
    const { sut, userSvc } = build();
    userSvc.user = null;
    fakeBcrypt.compare.mockClear();
    await expect(sut.login({ emailOrUserName: 'nobody@x.test', password: 'p' })).rejects.toBeInstanceOf(UnauthorizedException);
    // The constant-time guard must still invoke compare so timing matches the
    // wrong-password path (which also calls compare exactly once).
    expect(fakeBcrypt.compare).toHaveBeenCalledTimes(1);
    expect(fakeBcrypt.compare).toHaveBeenCalledWith('p', expect.stringMatching(/^\$2[aby]\$12\$/));

    // Cross-check: the KNOWN-user wrong-password branch also calls compare exactly once.
    const { sut: sut2, userSvc: userSvc2 } = build();
    userSvc2.user = u;
    fakeBcrypt.compare.mockClear();
    await expect(sut2.login({ emailOrUserName: 'a@b', password: 'wrong' })).rejects.toBeInstanceOf(UnauthorizedException);
    expect(fakeBcrypt.compare).toHaveBeenCalledTimes(1);
  });

  it('runs a dummy bcrypt.compare when the user exists but has no password (OAuth-only account)', async () => {
    const { sut, userSvc } = build();
    userSvc.user = { ...u, hashedPassword: undefined };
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
    fakeBcrypt.compare.mockImplementation((plain: string, hash: string) => Promise.resolve(hash === `bc(${plain})`));
    fakeBcrypt.hash.mockImplementation((plain: string) => Promise.resolve(`bc(${plain})`));
  });

  function build(sessionRows: RefreshTokenSession[] = []) {
    const userSvc = new FakeUserService();
    userSvc.user = u;
    const sessionRepo = repoStub<RefreshTokenSession>(sessionRows);
    const userRepo = repoStub<User>([u]);
    const jwt = {
      signAsync: jest.fn(() => Promise.resolve('new-token')),
    } as unknown as JwtService;
    const mailer = fakeMailer();
    const sut = new AuthService(
      userSvc as unknown as UserService,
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
      fakeCounts(),
    );
    return { sut, sessionRepo, mailer };
  }

  it('rotates session when jti matches a stored hash', async () => {
    const session = {
      refreshTokenSessionId: 's1',
      jtiSha256: hashJti('theJti'),
      user: { userId: 'u1' },
      standardFields: { createdDate: new Date() },
    } as RefreshTokenSession;
    const { sut, sessionRepo } = build([session]);
    const rights = jest.spyOn(FakeUserService.prototype, 'computeUserPermissions');

    const out = await sut.refresh({ sub: 'u1', jti: 'theJti' });

    // With the transaction that holds the lock, so from the primary: a replica may not have the change yet. (svc-962-03)
    expect(rights).toHaveBeenCalledWith('u1', expect.objectContaining({ withRepository: expect.any(Function) as unknown }));
    rights.mockRestore();
    expect(out.response.accessToken).toBe('new-token');
    expect(out.refreshToken).toBe('new-token');
    // The same row, found by the used code: deleted and inserted anew, a sign-out at this moment would miss it.
    expect(sessionRepo.update).toHaveBeenCalledWith({ refreshTokenSessionId: 's1', jtiSha256: hashJti('theJti') }, expect.objectContaining({ expiresAt: expect.any(Date) as Date }));
    expect(sessionRepo.rows).toHaveLength(1);
    expect(sessionRepo.rows[0].jtiSha256).not.toBe(hashJti('theJti'));
  });

  it('only one of two concurrent refreshes of the same token succeeds (M3)', async () => {
    const session = {
      refreshTokenSessionId: 's1',
      jtiSha256: hashJti('theJti'),
      user: { userId: 'u1' },
      standardFields: { createdDate: new Date() },
    } as RefreshTokenSession;
    const { sut } = build([session]);

    const [a, b] = await Promise.allSettled([sut.refresh({ sub: 'u1', jti: 'theJti' }), sut.refresh({ sub: 'u1', jti: 'theJti' })]);

    const fulfilled = [a, b].filter((r) => r.status === 'fulfilled');
    const rejected = [a, b].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(UnauthorizedException);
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
      signAsync: jest.fn(() => Promise.resolve('x')),
    } as unknown as JwtService;
    const sut = new AuthService(
      userSvc as unknown as UserService,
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
      fakeCounts(),
    );
    await expect(sut.refresh({ sub: 'u1', jti: 'theJti' })).rejects.toBeInstanceOf(UnauthorizedException);
  });
});

// The answer to a refresh can be slower than a sign-out or a sign-in as somebody else.
// The browser then takes its cookie last, and that cookie must be worth nothing (web-904).
describe('AuthService: a refresh whose answer comes after the end of the session', () => {
  const person = (userId: string) => ({ userId, emailOrUserName: userId, name: userId, hashedPassword: TEST_PWHASH, tokenVersion: 0, isAccountActive: true }) as User;

  function build() {
    const userSvc = new FakeUserService();
    const sessionRepo = repoStub<RefreshTokenSession>([]);
    let n = 0;
    sessionRepo.create.mockImplementation((dto: object) => ({ ...dto, refreshTokenSessionId: `s${++n}`, standardFields: { createdDate: new Date(Date.UTC(2026, 0, 1, 0, 0, n)) } }));
    const jwt = {
      signAsync: jest.fn((payload: object) => Promise.resolve(JSON.stringify(payload))),
      verifyAsync: jest.fn((token: string) => Promise.resolve().then(() => JSON.parse(token) as object)),
    };
    const users = repoStub<User>([person('anna'), person('ben')]);
    const sut = new AuthService(userSvc as unknown as UserService, users, sessionRepo, jwt as unknown as JwtService, 'access', 'refresh', '15m', '30d', repoStub<RoleMembership>([]), fakeMailer(), 'http://test.local', fakeCounts());
    const as = (userId: string) => (userSvc.user = person(userId));
    const read = (token: string) => JSON.parse(token) as { sub: string; jti: string; sid: string; auth_time?: number };
    const signIn = (userId: string, cookie?: string) => {
      as(userId);
      return sut.login({ emailOrUserName: userId, password: 'right-password' }, cookie);
    };
    return { sut, sessionRepo, jwt, as, read, signIn };
  }

  beforeEach(() => {
    fakeBcrypt.compare.mockReset();
    fakeBcrypt.compare.mockImplementation((plain: string) => Promise.resolve(plain === 'right-password'));
  });

  it('is of no use after a sign-out with the cookie from before the refresh', async () => {
    const { sut, sessionRepo, read, signIn } = build();
    const before = read((await signIn('anna')).refreshToken);
    const late = read((await sut.refresh(before)).refreshToken);
    await sut.logout(before);
    expect(sessionRepo.rows).toEqual([]);
    await expect(sut.refresh(late)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('is of no use after somebody else signed in in the same browser', async () => {
    const { sut, read, signIn, as } = build();
    const before = (await signIn('anna')).refreshToken;
    const late = read((await sut.refresh(read(before))).refreshToken);
    const ben = read((await signIn('ben', before)).refreshToken);
    as('anna');
    await expect(sut.refresh(late)).rejects.toBeInstanceOf(UnauthorizedException);
    as('ben');
    await expect(sut.refresh(ben)).resolves.toBeDefined();
  });

  // So that the browser can tell a late answer for the person before from the session of the next one (web-906-01).
  it('says in each access token when the person signed in, by the clock of the database', async () => {
    const { sut, read, signIn, as } = build();
    const anna = await signIn('anna');
    const ben = await signIn('ben');
    as('anna');
    const late = await sut.refresh(read(anna.refreshToken));
    expect([anna, late, ben].map((s) => read(s.response.accessToken).auth_time)).toEqual([1, 1, 2].map((s) => Date.UTC(2026, 0, 1, 0, 0, s) / 1000));
  });

  it('a sign-in ends no session if the password is wrong, if it is the same person or if the cookie is not ours', async () => {
    const { sut, sessionRepo, jwt, signIn } = build();
    const cookie = (await signIn('anna')).refreshToken;
    await expect(sut.login({ emailOrUserName: 'anna', password: 'wrong' }, cookie)).rejects.toBeInstanceOf(UnauthorizedException);
    await signIn('anna', cookie);
    expect(sessionRepo.rows).toHaveLength(2);
    await signIn('ben', 'not a token');
    expect(sessionRepo.rows).toHaveLength(3);
    expect(jwt.verifyAsync).toHaveBeenCalledWith(cookie, { secret: 'refresh', algorithms: ['HS256'] });
  });
});

describe('AuthService.logout', () => {
  beforeEach(() => {
    fakeBcrypt.compare.mockReset();
    fakeBcrypt.compare.mockImplementation((plain: string, hash: string) => Promise.resolve(hash === `bc(${plain})`));
  });

  it('deletes the matched session row', async () => {
    const session = {
      refreshTokenSessionId: 's1',
      jtiSha256: hashJti('theJti'),
      user: { userId: 'u1' },
    } as RefreshTokenSession;
    const sessionRepo = repoStub<RefreshTokenSession>([session]);
    const sut = new AuthService(
      new FakeUserService() as unknown as UserService,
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
      fakeCounts(),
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
      new FakeUserService() as unknown as UserService,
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
      fakeCounts(),
    );

    await expect(sut.logout({ sub: 'u1', jti: 'theJti' })).resolves.toBeUndefined();
    expect(sessionRepo.delete).not.toHaveBeenCalled();
  });
});

describe('AuthService.changePassword', () => {
  beforeEach(() => {
    fakeBcrypt.compare.mockReset();
    fakeBcrypt.hash.mockReset();
    fakeBcrypt.compare.mockImplementation((plain: string, hash: string) => Promise.resolve(hash === `bc(${plain})`));
    fakeBcrypt.hash.mockImplementation((plain: string) => Promise.resolve(`bc(${plain})`));
  });

  const u: User = {
    userId: 'u1',
    emailOrUserName: 'a@b',
    name: 'A',
    hashedPassword: 'bc(old-pw)',
    tokenVersion: 3,
    isAccountActive: true,
    mustChangePassword: true,
  } as User;

  it('clears mustChangePassword, bumps tokenVersion, purges sessions, and returns a fresh session (PL-1 D5)', async () => {
    const userSvc = new FakeUserService();
    userSvc.user = u;
    const userRepo = repoStub<User>([{ ...u }]);
    userRepo.update.mockImplementation((_where: unknown, patch: Partial<User>) => Promise.resolve((Object.assign(userRepo.rows[0], patch), { affected: 1 })));
    const sessionRepo = repoStub<RefreshTokenSession>([]);
    const jwt = {
      signAsync: jest.fn((_payload: object) => Promise.resolve('new-access-token')),
    } as unknown as JwtService;
    const sut = new AuthService(
      userSvc as unknown as UserService,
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
      fakeCounts(),
    );

    const session = await sut.changePassword('u1', {
      oldPassword: 'old-pw',
      newPassword: 'correct-horse-battery-staple-92',
    });

    expect(userRepo.update).toHaveBeenCalledWith({ userId: 'u1' }, { hashedPassword: 'bc(correct-horse-battery-staple-92)', tokenVersion: 4, mustChangePassword: false, passwordResetCodeHash: null, passwordResetCodeExpiresAt: null });
    expect(sessionRepo.deleteQueryBuilder.where).toHaveBeenCalledWith('"userId" = :userId', { userId: 'u1' });
    expect(sessionRepo.deleteQueryBuilder.execute).toHaveBeenCalled();
    // D5: the caller just proved the new password — mint them a fresh session
    // rather than forcing a separate login round-trip.
    expect(session.response.accessToken).toBeDefined();
    expect(session.response.accessToken).toBe('new-access-token');
    // The access token MUST carry the bumped tokenVersion, or the strategy's
    // DB check rejects every subsequent request.
    expect(jwt.signAsync).toHaveBeenCalledWith(expect.objectContaining({ sub: 'u1', tokenVersion: 4 }), expect.anything());
  });

  it('changes nothing if the old password was changed or taken away since it was checked (svc-911-02)', async () => {
    const userSvc = new FakeUserService();
    userSvc.user = u;
    const userRepo = repoStub<User>([{ ...u, hashedPassword: 'bc(another)', tokenVersion: 4 }]);
    const sessionRepo = repoStub<RefreshTokenSession>([]);
    const jwt = { signAsync: jest.fn() } as unknown as JwtService;
    const sut = new AuthService(userSvc as unknown as UserService, userRepo, sessionRepo, jwt, 'a', 'r', '15m', '30d', repoStub<RoleMembership>([]), fakeMailer(), 'http://test.local', fakeCounts());
    await expect(sut.changePassword('u1', { oldPassword: 'old-pw', newPassword: 'correct-horse-battery-staple-92' })).rejects.toBeInstanceOf(UnauthorizedException);
    expect(userRepo.update).not.toHaveBeenCalled();
    expect(sessionRepo.deleteQueryBuilder.execute).not.toHaveBeenCalled();
    expect(sessionRepo.rows).toEqual([]);
  });

  it('throws BadRequest when new password is too weak (zxcvbn gate, R-6.3)', async () => {
    const userSvc = new FakeUserService();
    userSvc.user = u;
    const userRepo = repoStub<User>([u]);
    const sut = new AuthService(
      userSvc as unknown as UserService,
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
      fakeCounts(),
    );
    // Correct old password, but the new password is trivially guessable: the
    // gate must reject it AFTER the old-password check and BEFORE any write.
    await expect(sut.changePassword('u1', { oldPassword: 'old-pw', newPassword: 'password1234' })).rejects.toBeInstanceOf(BadRequestException);
    expect(userRepo.update).not.toHaveBeenCalled();
  });

  it('throws Unauthorized when old password mismatches', async () => {
    const userSvc = new FakeUserService();
    userSvc.user = u;
    const sut = new AuthService(
      userSvc as unknown as UserService,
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
      fakeCounts(),
    );
    await expect(sut.changePassword('u1', { oldPassword: 'wrong', newPassword: 'new-pw' })).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('throws Unauthorized when user not found/inactive', async () => {
    const userSvc = new FakeUserService();
    userSvc.user = null;
    const sut = new AuthService(
      userSvc as unknown as UserService,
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
      fakeCounts(),
    );
    await expect(sut.changePassword('u1', { oldPassword: 'x', newPassword: 'new-pw' })).rejects.toBeInstanceOf(UnauthorizedException);
  });
});

describe('AuthService.requestPasswordReset', () => {
  beforeEach(() => {
    fakeBcrypt.compare.mockReset();
    fakeBcrypt.hash.mockReset();
    fakeBcrypt.hash.mockImplementation((plain: string) => Promise.resolve(`bc(${plain})`));
  });

  function build() {
    const userSvc = new FakeUserService();
    const sessionRepo = repoStub<RefreshTokenSession>([]);
    const userRepo = repoStub<User>([]);
    const jwt = {
      signAsync: jest.fn(() => Promise.resolve('tok')),
    } as unknown as JwtService;
    const mailer = fakeMailer();
    const sut = new AuthService(userSvc as unknown as UserService, userRepo, sessionRepo, jwt, 'access', 'refresh', '15m', '30d', repoStub<RoleMembership>([]), mailer, 'http://test.local', fakeCounts());
    const calls = (start: string): unknown[][] => (sessionRepo.manager.query as unknown as jest.Mock<unknown, [string, unknown[]]>).mock.calls.filter(([sql]) => sql.includes(start)).map(([, params]) => params);
    return {
      sut,
      userSvc,
      mailer,
      /** The links that are good beside the last one, each with its user, hash and expiry. */
      pending: () => calls('INSERT INTO "password_link_codes_pending"'),
      /** Those that took the place of the last one. */
      settled: () => calls('UPDATE "users"'),
    };
  }

  it('is silent when no user matches the identifier', async () => {
    const { sut, userSvc, mailer, settled } = build();
    userSvc.user = null;

    await sut.requestPasswordReset({ emailOrUserName: 'nobody@example.com' });

    expect(mailer.send).not.toHaveBeenCalled();
    expect(settled()).toEqual([]);
  });

  it('is silent when the user exists but is inactive (findActiveByEmail returns null)', async () => {
    const { sut, userSvc, mailer, settled } = build();
    userSvc.user = null; // findActiveByEmail filters inactive → returns null

    await sut.requestPasswordReset({ emailOrUserName: 'inactive@example.com' });

    expect(mailer.send).not.toHaveBeenCalled();
    expect(settled()).toEqual([]);
  });

  it('happy path: hashes a UUID token, sets a 1h expiry, persists, and sends one email', async () => {
    const { sut, userSvc, mailer, pending, settled } = build();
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
    await flushAsyncDispatch(); // let the fire-and-forget persist + email settle

    // bcrypt.hash called once with a UUID-shaped plaintext and the standard rounds
    expect(fakeBcrypt.hash).toHaveBeenCalledTimes(1);
    const hashedPlaintext = callArg<string>(fakeBcrypt.hash, 0);
    const hashedRounds = callArg<number>(fakeBcrypt.hash, 1);
    expect(hashedPlaintext).toMatch(/^[0-9a-f-]{36}$/);
    expect(hashedRounds).toBe(12);

    // stored once, for the right user, and then as the only one
    expect(settled()).toHaveLength(1);
    expect(pending()).toEqual([['u1', `bc(${hashedPlaintext})`, expect.any(Date)]]);
    const expiryMs = (pending()[0][2] as Date).getTime();
    expect(expiryMs).toBeGreaterThanOrEqual(before + 60 * 60 * 1000);
    expect(expiryMs).toBeLessThanOrEqual(after + 60 * 60 * 1000);

    // mailer called exactly once
    expect(mailer.send).toHaveBeenCalledTimes(1);
  });

  it('stops after a few in an hour, per account, and leaves the last code as it was (svc-018-06)', async () => {
    const { sut, userSvc, mailer, settled } = build();
    const ask = async (userId: string): Promise<void> => {
      userSvc.user = { userId, emailOrUserName: `${userId}@b.invalid`, isAccountActive: true } as User;
      await sut.requestPasswordReset({ emailOrUserName: 'whatever the case or the spelling' });
      await flushAsyncDispatch();
    };
    for (let i = 0; i < 8; i++) await ask('flooded');
    expect(mailer.send).toHaveBeenCalledTimes(5);
    expect(settled()).toHaveLength(5);
    // The same work and the same answer as before, or the caller could tell that the account exists.
    expect(fakeBcrypt.hash).toHaveBeenCalledTimes(8);

    await ask('other');
    expect(mailer.send).toHaveBeenLastCalledWith(expect.objectContaining({ to: 'other@b.invalid' }));
  });

  it('a mail that cannot be sent is not one of them, and leaves the last link as it was (svc-962-07)', async () => {
    const { sut, userSvc, mailer, settled } = build();
    userSvc.user = { userId: 'u1', emailOrUserName: 'a@b.invalid', isAccountActive: true } as User;
    const ask = async (): Promise<void> => {
      await sut.requestPasswordReset({ emailOrUserName: 'a@b.invalid' });
      await flushAsyncDispatch();
    };
    mailer.send.mockRejectedValue(new Error('no mail server'));
    for (let i = 0; i < 7; i++) await ask();
    expect(settled()).toEqual([]);
    mailer.send.mockResolvedValue(undefined);
    for (let i = 0; i < 7; i++) await ask();
    expect(settled()).toHaveLength(5);
  });

  it('they start again once the password was set (svc-962-07)', async () => {
    const { sut, userSvc, mailer } = build();
    const ask = async (hashedPassword: string): Promise<void> => {
      userSvc.user = { userId: 'u1', emailOrUserName: 'a@b.invalid', isAccountActive: true, hashedPassword } as User;
      await sut.requestPasswordReset({ emailOrUserName: 'a@b.invalid' });
      await flushAsyncDispatch();
    };
    for (let i = 0; i < 7; i++) await ask('old');
    await ask('new');
    expect(mailer.send).toHaveBeenCalledTimes(6);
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
    await flushAsyncDispatch();

    const params = callArg<{ to: string; subject: string; body: string }>(mailer.send, 0);
    expect(params.to).toBe('a@b');
    expect(params.subject).toContain('Reset');
    expect(params.body).toMatch(/http:\/\/test\.local\/reset#token=u1\.[0-9a-f-]{36}/);
    expect(params.body).toContain('expires in 1 hour');
  });

  it('dispatches the email FIRE-AND-FORGET — request does not await the persist/send chain (timing parity vs unknown user)', async () => {
    const { sut, userSvc, mailer, settled } = build();
    userSvc.user = { userId: 'u1', emailOrUserName: 'a@b', name: 'A', tokenVersion: 0, isAccountActive: true } as User;

    // Gate the email send on a deferred we control. The code becomes the only one BEHIND
    // this awaited send inside the fire-and-forget dispatch. If the request
    // path awaited the chain, requestPasswordReset would hang until we release
    // the deferred; instead it resolves immediately and the persist has not run
    // — proving neither the DB write nor the SMTP round-trip can move the
    // response time and leak account existence.
    let releaseSend: () => void = () => undefined;
    mailer.send.mockReturnValueOnce(new Promise<void>((resolve) => (releaseSend = resolve)));

    await sut.requestPasswordReset({ emailOrUserName: 'a@b' }); // resolves WITHOUT awaiting the gated chain
    expect(settled()).toEqual([]);

    // Release the send; the chain now completes out of the request path.
    releaseSend();
    await flushAsyncDispatch();
    expect(settled()).toHaveLength(1);
    expect(mailer.send).toHaveBeenCalledTimes(1);
  });

  it('both known and unknown branches perform exactly one bcrypt.hash (cost parity)', async () => {
    const { sut, userSvc } = build();
    // Unknown user → dummy hash only.
    userSvc.user = null;
    await sut.requestPasswordReset({ emailOrUserName: 'nobody@example.com' });
    expect(fakeBcrypt.hash).toHaveBeenCalledTimes(1);

    fakeBcrypt.hash.mockClear();

    // Known user → exactly one real token hash in the request path.
    userSvc.user = { userId: 'u1', emailOrUserName: 'a@b', name: 'A', tokenVersion: 0, isAccountActive: true } as User;
    await sut.requestPasswordReset({ emailOrUserName: 'a@b' });
    expect(fakeBcrypt.hash).toHaveBeenCalledTimes(1);
    await flushAsyncDispatch();
  });
});

describe('AuthService.confirmPasswordReset (rejections)', () => {
  beforeEach(() => {
    fakeBcrypt.compare.mockReset();
    fakeBcrypt.hash.mockReset();
    fakeBcrypt.compare.mockImplementation((plain: string, hash: string) => Promise.resolve(hash === `bc(${plain})`));
    fakeBcrypt.hash.mockImplementation((plain: string) => Promise.resolve(`bc(${plain})`));
  });

  function build() {
    const userSvc = new FakeUserService();
    const sessionRepo = repoStub<RefreshTokenSession>([]);
    const userRepo = repoStub<User>([]);
    const jwt = {
      signAsync: jest.fn(() => Promise.resolve('tok')),
    } as unknown as JwtService;
    const mailer = fakeMailer();
    const sut = new AuthService(userSvc as unknown as UserService, userRepo, sessionRepo, jwt, 'access', 'refresh', '15m', '30d', repoStub<RoleMembership>([]), mailer, 'http://test.local', fakeCounts());
    return { sut, userSvc, userRepo, sessionRepo, mailer };
  }

  function activeUserWithLiveToken(): User {
    return {
      userId: '01a00000-0000-7000-8000-000000000001',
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
    const { sut } = build();
    await expect(
      sut.confirmPasswordReset({
        token: '01a00000-0000-7000-8000-000000000002.real-uuid',
        newPassword: 'newpass12',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects when the user has no outstanding hash (never requested)', async () => {
    const { sut, userRepo } = build();
    userRepo.rows.push({
      ...activeUserWithLiveToken(),
      passwordResetCodeHash: undefined,
    });
    await expect(
      sut.confirmPasswordReset({
        token: '01a00000-0000-7000-8000-000000000001.real-uuid',
        newPassword: 'newpass12',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects when the user has no expiry recorded', async () => {
    const { sut, userRepo } = build();
    userRepo.rows.push({
      ...activeUserWithLiveToken(),
      passwordResetCodeExpiresAt: undefined,
    });
    await expect(
      sut.confirmPasswordReset({
        token: '01a00000-0000-7000-8000-000000000001.real-uuid',
        newPassword: 'newpass12',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects when the token has expired', async () => {
    const { sut, userRepo } = build();
    userRepo.rows.push({
      ...activeUserWithLiveToken(),
      passwordResetCodeExpiresAt: new Date(Date.now() - 1000),
    });
    await expect(
      sut.confirmPasswordReset({
        token: '01a00000-0000-7000-8000-000000000001.real-uuid',
        newPassword: 'newpass12',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects when bcrypt compare fails (wrong token)', async () => {
    const { sut, userRepo } = build();
    userRepo.rows.push(activeUserWithLiveToken());
    await expect(
      sut.confirmPasswordReset({
        token: '01a00000-0000-7000-8000-000000000001.wrong-uuid',
        newPassword: 'newpass12',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('AuthService.confirmPasswordReset (happy path)', () => {
  beforeEach(() => {
    fakeBcrypt.compare.mockReset();
    fakeBcrypt.hash.mockReset();
    fakeBcrypt.compare.mockImplementation((plain: string, hash: string) => Promise.resolve(hash === `bc(${plain})`));
    fakeBcrypt.hash.mockImplementation((plain: string) => Promise.resolve(`bc(${plain})`));
  });

  function build() {
    const userSvc = new FakeUserService();
    const sessionRepo = repoStub<RefreshTokenSession>([]);
    const userRepo = repoStub<User>([]);
    (userRepo.update as unknown as jest.Mock).mockImplementation(() => Promise.resolve({ affected: 1 }));
    const jwt = {
      signAsync: jest.fn(() => Promise.resolve('tok')),
    } as unknown as JwtService;
    const mailer = fakeMailer();
    const sut = new AuthService(userSvc as unknown as UserService, userRepo, sessionRepo, jwt, 'access', 'refresh', '15m', '30d', repoStub<RoleMembership>([]), mailer, 'http://test.local', fakeCounts());
    return { sut, userSvc, userRepo, sessionRepo, mailer };
  }

  it('sets no password when another request used the code since it was checked', async () => {
    const { sut, userRepo, sessionRepo } = build();
    const user = { userId: '01a00000-0000-7000-8000-000000000001', emailOrUserName: 'a@b', name: 'A', tokenVersion: 7, isAccountActive: true, passwordResetCodeHash: 'bc(real-uuid)', passwordResetCodeExpiresAt: new Date(Date.now() + 60_000) } as User;
    userRepo.findOne.mockResolvedValueOnce(user);
    userRepo.rows.push({ ...user, passwordResetCodeHash: null });
    await expect(sut.confirmPasswordReset({ token: `${user.userId}.real-uuid`, newPassword: 'correct-horse-battery-staple-92' })).rejects.toBeInstanceOf(BadRequestException);
    expect(userRepo.update).not.toHaveBeenCalled();
    expect(sessionRepo.deleteQueryBuilder.execute).not.toHaveBeenCalled();
  });

  it('writes the new password, bumps tokenVersion, clears reset cols + mustChangePassword, and deletes all sessions', async () => {
    const { sut, userRepo, sessionRepo } = build();
    // Only in the primary: the replica does not have the code yet (svc-986-02).
    userRepo.rows.push({
      userId: '01a00000-0000-7000-8000-000000000001',
      emailOrUserName: 'a@b',
      name: 'A',
      tokenVersion: 7,
      isAccountActive: true,
      passwordResetCodeHash: 'bc(real-uuid)',
      passwordResetCodeExpiresAt: new Date(Date.now() + 60 * 1000),
      mustChangePassword: true,
    } as User);

    await sut.confirmPasswordReset({
      token: '01a00000-0000-7000-8000-000000000001.real-uuid',
      newPassword: 'correct-horse-battery-staple-92',
    });

    // bcrypt.compare called once with the plaintext UUID and the stored hash
    expect(fakeBcrypt.compare).toHaveBeenCalledWith('real-uuid', 'bc(real-uuid)');
    // bcrypt.hash called once for the new password with the standard rounds
    expect(fakeBcrypt.hash).toHaveBeenCalledWith('correct-horse-battery-staple-92', 12);

    // exactly one userRepo.update with the five expected fields
    expect(userRepo.update).toHaveBeenCalledTimes(1);
    const where = callArg<Record<string, unknown>>(userRepo.update, 0);
    const payload = callArg<{ hashedPassword: string; tokenVersion: number; passwordResetCodeHash: null; passwordResetCodeExpiresAt: null; mustChangePassword: boolean }>(userRepo.update, 1);
    expect(where).toEqual({ userId: '01a00000-0000-7000-8000-000000000001' });
    // The code is compared again with the row locked: that is what makes the link work once.
    expect(userRepo.findOne).toHaveBeenCalledWith({ where: { userId: '01a00000-0000-7000-8000-000000000001', isAccountActive: true }, lock: { mode: 'pessimistic_write' } });
    expect(payload.hashedPassword).toBe('bc(correct-horse-battery-staple-92)');
    expect(payload.tokenVersion).toBe(8);
    expect(payload.passwordResetCodeHash).toBeNull();
    expect(payload.passwordResetCodeExpiresAt).toBeNull();
    // PL-1 D5: a completed password reset also clears the forced-change flag —
    // the user just set a real password, so there's nothing left to force.
    expect(payload.mustChangePassword).toBe(false);

    // all refresh sessions for this user are deleted
    expect(sessionRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
    expect(sessionRepo.deleteQueryBuilder.where).toHaveBeenCalledWith('"userId" = :userId', { userId: '01a00000-0000-7000-8000-000000000001' });
    expect(sessionRepo.deleteQueryBuilder.execute).toHaveBeenCalledTimes(1);
  });
});

describe('AuthService.toSummary', () => {
  function build() {
    const sut = new AuthService(
      new FakeUserService() as unknown as UserService,
      repoStub<User>([]),
      repoStub<RefreshTokenSession>([]),
      { signAsync: jest.fn() } as unknown as JwtService,
      'a',
      'r',
      '15m',
      '30d',
      repoStub<RoleMembership>([]),
      fakeMailer(),
      'http://test.local',
      fakeCounts(),
    );
    return { sut };
  }

  const baseUser: User = {
    userId: '01a00000-0000-7000-8000-000000000001',
    emailOrUserName: 'a@b',
    name: 'A',
    tokenVersion: 0,
    isAccountActive: true,
  } as User;

  it('surfaces mustChangePassword: true', () => {
    const { sut } = build();
    expect(sut.toSummary({ ...baseUser, mustChangePassword: true }).mustChangePassword).toBe(true);
  });

  it('surfaces mustChangePassword: false', () => {
    const { sut } = build();
    expect(sut.toSummary({ ...baseUser, mustChangePassword: false }).mustChangePassword).toBe(false);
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
      userSvc as unknown as UserService,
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
      fakeCounts(),
    );
    return { sut, userSvc, userRepo, mailer };
  }

  it('updateProfile patches the row and returns updated summary', async () => {
    // The user service reads from the replica, which can still have the old row (svc-019-05).
    const { sut, userRepo } = build();
    userRepo.findOne.mockResolvedValue({ ...u, name: 'A2', preferredTheme: 'dark' });

    const out = await sut.updateProfile('u1', {
      name: 'A2',
      preferredTheme: 'dark',
    });

    expect(userRepo.update).toHaveBeenCalledWith({ userId: 'u1' }, { name: 'A2', preferredTheme: 'dark' });
    expect(out.name).toBe('A2');
    expect(out.preferredTheme).toBe('dark');
  });

  it('updateProfile refuses an account that is closed', async () => {
    const { sut, userRepo } = build();
    userRepo.findOne.mockResolvedValue({ ...u, isAccountActive: false });
    await expect(sut.updateProfile('u1', { name: 'A2' })).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('updateProfile maps only the allowed fields — an unexpected key is NOT written (no mass-assignment)', async () => {
    const { sut, userRepo } = build();
    // A rogue field that passed validation (e.g. forbidNonWhitelisted off) must
    // never reach the row. Explicit field-by-field mapping drops it.
    await sut.updateProfile('u1', { name: 'A2', isAccountActive: false, tokenVersion: 999, hashedPassword: 'pwn' } as unknown as Parameters<typeof sut.updateProfile>[1]);
    const patch = callArg<Record<string, unknown>>(userRepo.update, 1);
    expect(patch).toEqual({ name: 'A2' });
    expect(patch).not.toHaveProperty('isAccountActive');
    expect(patch).not.toHaveProperty('tokenVersion');
    expect(patch).not.toHaveProperty('hashedPassword');
  });

  it('getProfile returns user + memberships', async () => {
    const { sut, userSvc } = build();
    // Stub computeUserPermissions on the fake (or just spy)
    const memberships: RoleMembership[] = [
      {
        roleMembershipId: 'm1',
        roleId: 'r1',
        userId: 'u1',
        organizationId: 'org-A',
        isActive: true,
      } as RoleMembership,
      {
        roleMembershipId: 'm2',
        roleId: 'r-platform',
        userId: 'u1',
        organizationId: undefined,
        isActive: true,
      } as unknown as RoleMembership,
    ];
    userSvc.user = u;
    // The service uses an injected membershipReadRepo; override the private
    // loader below for assertion clarity (private surface accessed via a typed
    // view, not `any`).
    const privateSut = sut as unknown as { loadMembershipsForProfile: (userId: string) => Promise<RoleMembership[]> };
    jest.spyOn(privateSut, 'loadMembershipsForProfile').mockResolvedValue(memberships);

    const out = await sut.getProfile('u1');

    expect(out.user.userId).toBe('u1');
    expect(out.memberships).toHaveLength(2);
    expect(out.memberships[0].roleMembershipId).toBe('m1');
    expect(out.memberships[1].organizationId).toBeNull(); // undefined is normalized to null on the DTO
  });

  it('getUserAccess returns the userPermissions shape', async () => {
    const { sut, userSvc } = build();
    userSvc.user = u;
    (userSvc as unknown as UserService).computeUserPermissions = jest.fn((): Promise<UserPermissionEntryDTO[]> => Promise.resolve([{ organizationId: 'org-A', permissions: [PermissionENUM.FLOW_READ] }]));

    const out = await sut.getUserAccess('u1');

    expect(out.userPermissions).toEqual([{ organizationId: 'org-A', permissions: ['FLOW_READ'] }]);
  });

  it('loadMembershipsForProfile queries via QueryBuilder carrying the @cross-org: marker', async () => {
    // Builds a custom membership repo whose createQueryBuilder records .comment() calls.
    const recordedComments: string[] = [];
    const rows: RoleMembership[] = [{ roleMembershipId: 'm1', userId: 'u1', organizationId: 'org-A', isActive: true } as RoleMembership];
    interface RecordingQb {
      comment: jest.Mock;
      leftJoin: jest.Mock;
      where: jest.Mock;
      andWhere: jest.Mock;
      getMany: jest.Mock;
    }
    const qb: RecordingQb = {
      comment: jest.fn(),
      leftJoin: jest.fn().mockReturnThis(),
      where: jest.fn(),
      andWhere: jest.fn(),
      getMany: jest.fn(),
    };
    qb.comment.mockImplementation((c: string) => {
      recordedComments.push(c);
      return qb;
    });
    qb.where.mockImplementation(() => qb);
    qb.andWhere.mockImplementation(() => qb);
    qb.getMany.mockImplementation(() => Promise.resolve(rows));
    const createQueryBuilder = jest.fn(() => qb);
    const membershipRepo = { createQueryBuilder } as unknown as Repository<RoleMembership>;
    const sut = new AuthService(
      new FakeUserService() as unknown as UserService,
      repoStub<User>([u]),
      repoStub<RefreshTokenSession>([]),
      { signAsync: jest.fn() } as unknown as JwtService,
      'a',
      'r',
      '15m',
      '30d',
      membershipRepo,
      fakeMailer(),
      'http://test.local',
      fakeCounts(),
    );

    const privateSut = sut as unknown as { loadMembershipsForProfile: (userId: string) => Promise<RoleMembership[]> };
    const out = await privateSut.loadMembershipsForProfile('u1');

    expect(createQueryBuilder).toHaveBeenCalled();
    expect(recordedComments.some((c) => /@cross-org:/i.test(c))).toBe(true);
    expect(out).toEqual(rows);
  });
});
