import type { NestExpressApplication } from '@nestjs/platform-express';
import { APP_GUARD } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { AuthService } from '../services/auth.service.js';
import { REFRESH_COOKIE_NAME, REFRESH_TOKEN_SECRET_INJECT, RefreshTokenStrategy } from '../strategies/refreshToken.strategy.js';
import { httpServer } from '../../../test/helpers/http.js';
import { AuthController } from './auth.controller.js';

/** The limits of POST /auth/refresh_token over HTTP; AppModule switches all limits off in tests. */
describe('POST /auth/refresh_token is limited per person, not per office (svc-018-05)', () => {
  const secret = 'a-secret-of-this-test-only';
  let app: NestExpressApplication;

  beforeEach(async () => {
    const mod = await Test.createTestingModule({
      imports: [PassportModule, ThrottlerModule.forRoot([{ ttl: 60_000, limit: 300 }])],
      controllers: [AuthController],
      providers: [
        RefreshTokenStrategy,
        { provide: REFRESH_TOKEN_SECRET_INJECT, useValue: secret },
        { provide: AuthService, useValue: { hasSession: ({ jti }: { jti: string }) => Promise.resolve(jti === 'j'), refresh: jest.fn().mockResolvedValue({ response: {}, refreshToken: 'next', refreshMaxAgeMs: 1000 }) } },
        { provide: APP_GUARD, useClass: ThrottlerGuard },
      ],
    }).compile();
    app = mod.createNestApplication<NestExpressApplication>();
    app.use(cookieParser());
    app.set('trust proxy', true);
    await app.init();
  });
  afterEach(() => app.close());

  const refresh = async (sub: string, ip: string, key = secret, jti = 'j'): Promise<number> => {
    const token = new JwtService().sign({ sub, jti }, { secret: key });
    return (await request(httpServer(app)).post('/auth/refresh_token').set('X-Forwarded-For', ip).set('Cookie', `${REFRESH_COOKIE_NAME}=${token}`)).status;
  };
  const times = async (n: number, one: (i: number) => Promise<number>): Promise<number[]> => {
    const seen = new Set<number>();
    for (let i = 0; i < n; i++) seen.add(await one(i));
    return [...seen];
  };

  it('forty people behind one address can all refresh', async () => {
    expect(await times(40, (i) => refresh(`person-${i}`, '192.0.2.1'))).toEqual([200]);
  });

  it('one person cannot go on without end, from whatever address, and stops nobody else', async () => {
    expect(await times(30, (i) => refresh('busy', `192.0.2.${i}`))).toEqual([200]);
    expect(await refresh('busy', '192.0.2.99')).toBe(429);
    expect(await refresh('other', '192.0.2.99')).toBe(200);
  });

  it('the cookie of a session that has ended does not count for the person (svc-962-05)', async () => {
    await times(40, () => refresh('victim', '192.0.2.1', secret, 'signed-out'));
    expect(await refresh('victim', '192.0.2.2')).toBe(200);
  });

  it('a cookie that somebody made up counts for the address and not for the person', async () => {
    expect(await times(40, () => refresh('victim', '192.0.2.1', 'another-secret'))).toEqual([401]);
    expect(await refresh('victim', '192.0.2.2')).toBe(200);
    expect(await times(260, () => refresh('victim', '192.0.2.1', 'another-secret'))).toEqual([401]);
    expect(await refresh('victim', '192.0.2.1', 'another-secret')).toBe(429);
  });
});
