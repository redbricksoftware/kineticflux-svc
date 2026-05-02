import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { RefreshTokenSession, User } from '@integrationbuilder/shared-dto';
import { Repository } from 'typeorm';
import { AuthService } from './auth.service';

const TEST_PWHASH = '$2b$10$abcdefghijklmnopqrstuuRzWZcCk6gPN8qD4x.KFLZqJxcRdTmHa'; // bcrypt('right-password', 10)

jest.mock('bcrypt', () => ({
  compare: jest.fn(async (plain: string, hash: string) => plain === 'right-password' && hash === TEST_PWHASH),
  hash: jest.fn(async (plain: string) => `hashed:${plain}`),
}));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fakeBcrypt = require('bcrypt') as { compare: jest.Mock; hash: jest.Mock };

class FakeUserService {
  user: User | null = null;
  async findActiveByEmail(): Promise<User | null> { return this.user; }
  async findActiveById(): Promise<User | null> { return this.user; }
  async computeUserPermissions(): Promise<any[]> { return []; }
}

function repoStub<T>(rows: T[]): Repository<T> & { rows: T[] } {
  const out: any = { rows };
  out.findOne = jest.fn(async (opts: any) => rows.find((r: any) =>
    Object.entries(opts.where).every(([k, v]) => r[k] === v)) ?? null);
  out.find = jest.fn(async () => rows);
  out.save = jest.fn(async (entity: any) => { rows.push(entity); return entity; });
  out.create = jest.fn((dto: any) => ({ ...dto }));
  out.delete = jest.fn(async () => ({ affected: 0 }));
  out.update = jest.fn(async () => ({ affected: 1 }));
  return out;
}

describe('AuthService.login', () => {
  const u: User = {
    userId: 'u1', emailOrUserName: 'a@b', name: 'A', hashedPassword: TEST_PWHASH,
    tokenVersion: 0, isAccountActive: true,
  } as User;

  function build() {
    const userSvc = new FakeUserService();
    const sessionRepo = repoStub<RefreshTokenSession>([]);
    const userRepo = repoStub<User>([]);
    const jwt = { signAsync: jest.fn(async (payload, opts) => `signed:${JSON.stringify(payload)}:${opts?.secret}`) } as unknown as JwtService;
    const sut = new AuthService(userSvc as any, userRepo, sessionRepo, jwt, 'access-secret', 'refresh-secret', '15m', '30d');
    return { sut, userSvc, sessionRepo, userRepo, jwt };
  }

  it('issues tokens + user summary on correct credentials', async () => {
    const { sut, userSvc, sessionRepo } = build();
    userSvc.user = u;

    const out = await sut.login({ emailOrUserName: 'a@b', password: 'right-password' });

    expect(out.accessToken).toMatch(/^signed:/);
    expect(out.refreshToken).toMatch(/^signed:/);
    expect(out.user).toEqual({
      userId: 'u1', emailOrUserName: 'a@b', name: 'A',
      preferredLanguage: undefined, preferredTheme: undefined, isAccountActive: true,
    });
    expect(sessionRepo.rows.length).toBe(1);
  });

  it('throws Unauthorized when user not found', async () => {
    const { sut, userSvc } = build();
    userSvc.user = null;
    await expect(sut.login({ emailOrUserName: 'no@b', password: 'x' })).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('throws Unauthorized when password mismatches', async () => {
    const { sut, userSvc } = build();
    userSvc.user = u;
    await expect(sut.login({ emailOrUserName: 'a@b', password: 'wrong' })).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('throws Unauthorized when user has no hashedPassword (OAuth-only)', async () => {
    const { sut, userSvc } = build();
    userSvc.user = { ...u, hashedPassword: undefined } as User;
    await expect(sut.login({ emailOrUserName: 'a@b', password: 'right-password' })).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
