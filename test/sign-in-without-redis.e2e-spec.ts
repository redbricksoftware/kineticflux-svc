import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import cookieParser from 'cookie-parser';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { User } from '@kineticflux/shared-dto';
import { httpServer } from './helpers/http.js';
import { SwitchedRedis } from './helpers/switchedRedis.js';
import { setRedisUrl } from './helpers/testRedis.js';
import { prodValidationPipe } from './helpers/validationPipe.js';

const PASSWORD = 'Correct-Horse-9-Battery';

/** Sign-in and session refresh work without Redis, with a limit that each server counts (D42). */
describe('Signing in without Redis (e2e)', () => {
  const redis = new SwitchedRedis(new URL(process.env.REDIS_URL ?? 'redis://localhost:6379'));
  const before = { redisUrl: process.env.REDIS_URL, nodeEnv: process.env.NODE_ENV };
  const emails: string[] = [];
  let app: NestExpressApplication;
  let ds: DataSource;
  let hashedPassword: string;
  let address = 0;

  const newAddress = (): string => `203.0.113.${++address}`;
  const newUser = async (): Promise<string> => {
    const emailOrUserName = `${randomUUID()}@e2e.test`;
    emails.push(emailOrUserName);
    await ds.getRepository(User).save({ emailOrUserName, name: 'E2E', hashedPassword, isAccountActive: true, userVerified: true, tokenVersion: 0, mustChangePassword: false });
    return emailOrUserName;
  };
  const login = (emailOrUserName: string, password: string, from = newAddress()): request.Test => request(httpServer(app)).post('/auth/login').set('X-Forwarded-For', from).send({ emailOrUserName, password });

  beforeAll(async () => {
    setRedisUrl(process.env, await redis.listen());
    const { AppModule } = await import('../src/app.module.js'); // reads REDIS_URL when it is imported
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication<NestExpressApplication>();
    app.set('trust proxy', true);
    app.use(cookieParser());
    app.useGlobalPipes(prodValidationPipe());
    await app.init();
    ds = module.get(DataSource);
    hashedPassword = await bcrypt.hash(PASSWORD, 4);
    process.env.NODE_ENV = 'development'; // rate limits are off under 'test'
  });
  afterEach(() => redis.set('up'));
  afterAll(async () => {
    process.env.NODE_ENV = before.nodeEnv;
    for (const emailOrUserName of emails) await ds.getRepository(User).delete({ emailOrUserName });
    await app.close();
    redis.close();
    setRedisUrl(process.env, before.redisUrl);
  });

  describe.each(['refusing', 'silent'] as const)('while Redis is %s', (mode) => {
    it('signs in and refreshes the session, and waits for Redis once at most', async () => {
      const email = await newUser();
      redis.set(mode);
      const started = Date.now();
      const res = await login(email, PASSWORD).expect(200);
      const cookie = String(res.headers['set-cookie']).split(';')[0];
      await request(httpServer(app)).post('/auth/refresh_token').set('X-Forwarded-For', newAddress()).set('Cookie', cookie).expect(200);
      expect(Date.now() - started).toBeLessThan(4000);
    });

    it('refuses the eleventh attempt on one account, whatever address it comes from, also after Redis is back', async () => {
      const email = await newUser();
      redis.set(mode);
      for (let i = 0; i < 10; i++) await login(email, 'wrong').expect(401);
      await login(email, PASSWORD).expect(429);
      redis.set('up');
      await login(email, PASSWORD).expect(429);
      await login(await newUser(), PASSWORD).expect(200);
    });

    it('refuses the eleventh attempt from one address, whatever account it is for', async () => {
      const from = newAddress();
      redis.set(mode);
      for (let i = 0; i < 10; i++) await login(`${randomUUID()}@e2e.test`, 'wrong', from).expect(401);
      await login(`${randomUUID()}@e2e.test`, 'wrong', from).expect(429);
    });

    it('answers 503 on the other routes that take a password or a code', async () => {
      redis.set(mode);
      for (const path of ['/auth/password-reset/request', '/auth/password-reset/confirm']) {
        await request(httpServer(app)).post(path).send({}).expect(503);
      }
    });
  });
});
