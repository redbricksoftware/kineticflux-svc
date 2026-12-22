import type { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import cookieParser from 'cookie-parser';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { PermissionENUM, PlatformAuditLog, RefreshTokenSession, User } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { bootstrapPlatformUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer } from './helpers/http.js';
import { prodValidationPipe } from './helpers/validationPipe.js';

const OLD = 'Correct-Horse-9-Battery';
const NEW = 'Another-Staple-7-Orbit';
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** What happens to sessions when the account changes at the same moment (svc-914-02, svc-914-03, svc-914-07). */
describe('Sessions while the account changes (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let staff: BootstrappedUser;
  const users: User[] = [];

  const newUser = async (): Promise<User> => {
    // A low cost, so that signing in also stores the password with the present cost.
    const user = await ds.getRepository(User).save({ emailOrUserName: `${randomUUID()}@e2e.test`, name: 'E2E', hashedPassword: await bcrypt.hash(OLD, 4), isAccountActive: true, userVerified: true, tokenVersion: 0, mustChangePassword: false });
    users.push(user);
    return user;
  };
  const login = (user: User, password = OLD): request.Test => request(httpServer(app)).post('/auth/login').send({ emailOrUserName: user.emailOrUserName, password });
  const cookieOf = (res: request.Response): string => String(res.headers['set-cookie']).split(';')[0];
  const refresh = (cookie: string): request.Test => request(httpServer(app)).post('/auth/refresh_token').set('Cookie', cookie);
  /** Runs `change` on the locked row, and commits it once `during` had time to read the old row. */
  const whileChanging = async (user: User, change: Pick<Partial<User>, 'tokenVersion' | 'hashedPassword'>, during: () => request.Test): Promise<number> => {
    let answer: Promise<request.Response> | undefined;
    await ds.transaction(async (em) => {
      await em.update(User, { userId: user.userId }, change);
      answer = during().then((res) => res);
      await sleep(1500);
    });
    return (await answer!).status;
  };

  beforeAll(async () => {
    app = (await Test.createTestingModule({ imports: [AppModule] }).compile()).createNestApplication();
    app.use(cookieParser());
    app.useGlobalPipes(prodValidationPipe());
    await app.init();
    ds = app.get(DataSource);
    staff = await bootstrapPlatformUser(ds, app.get(JwtService, { strict: false }), [PermissionENUM.SUPER_ADMIN_SUPER_ADMIN]);
  });
  afterAll(async () => {
    for (const { userId } of users) {
      await ds.getRepository(RefreshTokenSession).delete({ user: { userId } });
      await ds.getRepository(User).delete({ userId });
    }
    await ds.getRepository(PlatformAuditLog).delete({ actorUserId: staff.user.userId });
    await deleteBootstrappedUser(ds, staff);
    await app.close();
  });

  describe('a refresh while the sessions are being deleted', () => {
    const tableName = (): string => ds.getRepository(RefreshTokenSession).metadata.tablePath;
    // Holds every DELETE back for a moment: the time between the two writes.
    beforeAll(async () => {
      await ds.query('CREATE OR REPLACE FUNCTION e2e_slow_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(1.5); RETURN NULL; END $$');
      await ds.query(`CREATE TRIGGER e2e_slow_delete BEFORE DELETE ON ${tableName()} FOR EACH STATEMENT EXECUTE FUNCTION e2e_slow_delete()`);
    });
    const deleting = async (): Promise<void> => {
      const waiting = `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'PgSleep'`;
      while ((await ds.query<unknown[]>(waiting)).length === 0) await sleep(20);
    };
    afterAll(() => ds.query('DROP FUNCTION e2e_slow_delete CASCADE'));

    it('gets nothing when the password was reset', async () => {
      const user = await newUser();
      const cookie = cookieOf(await login(user).expect(200));
      await ds.getRepository(User).update({ userId: user.userId }, { passwordResetCodeHash: await bcrypt.hash('code', 4), passwordResetCodeExpiresAt: new Date(Date.now() + 60_000) });
      const reset = request(httpServer(app))
        .post('/auth/password-reset/confirm')
        .send({ token: `${user.userId}.code`, newPassword: NEW })
        .then((res) => res.status);
      await deleting();
      await refresh(cookie).expect(401);
      expect(await reset).toBeLessThan(300);
    });

    it('gets nothing when the password was changed', async () => {
      const user = await newUser();
      const session = await login(user).expect(200);
      const change = request(httpServer(app))
        .post('/auth/change-password')
        .set('Authorization', `Bearer ${(session.body as { accessToken: string }).accessToken}`)
        .send({ oldPassword: OLD, newPassword: NEW })
        .then((res) => res.status);
      await deleting();
      await refresh(cookieOf(session)).expect(401);
      expect(await change).toBeLessThan(300);
    });
  });

  it('a closed account has no session left when it is opened again', async () => {
    const user = await newUser();
    const cookie = cookieOf(await login(user).expect(200));
    const setActive = (isAccountActive: boolean): request.Test => request(httpServer(app)).patch(`/admin/users/${user.userId}`).set('Authorization', `Bearer ${staff.accessToken}`).send({ isAccountActive });
    await setActive(false).expect(200);
    await setActive(true).expect(200);
    await refresh(cookie).expect(401);
    await login(user).expect(200);
  });

  it('the right password signs in when the role changes at that moment', async () => {
    const user = await newUser();
    expect(await whileChanging(user, { tokenVersion: 1 }, () => login(user))).toBe(200);
  });

  it('a password that is replaced at that moment does not sign in', async () => {
    const user = await newUser();
    expect(await whileChanging(user, { tokenVersion: 1, hashedPassword: await bcrypt.hash(NEW, 4) }, () => login(user))).toBe(401);
  });

  it('a new password is taken when the role changes at that moment, and the tokens from before stop working', async () => {
    const user = await newUser();
    const { accessToken } = (await login(user).expect(200)).body as { accessToken: string };
    const change = (): request.Test => request(httpServer(app)).post('/auth/change-password').set('Authorization', `Bearer ${accessToken}`).send({ oldPassword: OLD, newPassword: NEW });
    expect(await whileChanging(user, { tokenVersion: 1 }, change)).toBeLessThan(300);
    expect((await ds.getRepository(User).findOneByOrFail({ userId: user.userId })).tokenVersion).toBe(2);
    await login(user, NEW).expect(200);
  });
});
