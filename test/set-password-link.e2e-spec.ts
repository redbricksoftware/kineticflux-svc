import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import * as bcrypt from 'bcrypt';
import { DataSource, type Repository } from 'typeorm';
import request from 'supertest';
import { PermissionENUM, PlatformAuditLog, RefreshTokenSession, RoleMembership, User } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { MailService, type SendMailParams } from '../src/mail/mail.service.js';
import { bootstrapPlatformUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { deleteSeededOrg } from './helpers/seedFixtures.js';
import { prodValidationPipe } from './helpers/validationPipe.js';

/** New accounts get an emailed link to choose their own password; staff never see one (ruling D35). */
describe('The link to set a first password (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let staff: BootstrappedUser;
  const mails: SendMailParams[] = [];
  const send = jest.fn<Promise<void>, [SendMailParams]>();
  const emails: string[] = [];
  const organizations: string[] = [];
  const PASSWORD = 'correct-horse-battery-staple-92';

  const post = (path: string, body: object = {}): request.Test => request(httpServer(app)).post(path).set('Authorization', `Bearer ${staff.accessToken}`).send(body);
  const newEmail = (): string => {
    const email = `invited-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@e2e.test`;
    emails.push(email);
    return email;
  };
  const invite = async (email = newEmail()): Promise<{ userId: string; email: string; token: string; body: Record<string, unknown> }> => {
    const res = await post('/admin/users', { emailOrUserName: email, name: 'Invited' }).expect(201);
    const body = jsonBody<Record<string, unknown>>(res);
    return { userId: body.userId as string, email, token: tokenIn(mails.at(-1)!), body };
  };
  const tokenIn = (mail: SendMailParams): string => /\/reset#token=(\S+)/.exec(mail.body)![1];
  const confirm = (token: string, newPassword = PASSWORD): request.Test => request(httpServer(app)).post('/auth/password-reset/confirm').send({ token, newPassword });
  const login = (email: string, password = PASSWORD): request.Test => request(httpServer(app)).post('/auth/login').send({ emailOrUserName: email, password });
  const row = (userId: string): Promise<User> => ds.getRepository(User).findOneByOrFail({ userId });

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MailService)
      .useValue({ delivers: true, send, sendTemplate: jest.fn() })
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();
    ds = module.get(DataSource);
    staff = await bootstrapPlatformUser(ds, module.get(JwtService), [PermissionENUM.SUPER_ADMIN_SUPER_ADMIN]);
  });
  beforeEach(() => {
    mails.length = 0;
    send.mockReset().mockImplementation((mail) => {
      mails.push(mail);
      return Promise.resolve();
    });
  });
  afterAll(async () => {
    for (const emailOrUserName of emails) {
      const user = await ds.getRepository(User).findOneBy({ emailOrUserName });
      if (!user) continue;
      await ds.getRepository(RoleMembership).delete({ userId: user.userId });
      await ds.getRepository(RefreshTokenSession).createQueryBuilder().delete().where('"userId" = :id', { id: user.userId }).execute();
      await ds.getRepository(User).delete({ userId: user.userId });
    }
    for (const organizationId of organizations) await deleteSeededOrg(ds, organizationId);
    await ds.getRepository(PlatformAuditLog).delete({ actorUserId: staff.user.userId });
    await deleteBootstrappedUser(ds, staff);
    await app.close();
  });

  it('goes to the person, not to staff, and lets them sign in with a password of their own', async () => {
    const { userId, email, token, body } = await invite();
    expect(mails).toHaveLength(1);
    expect(mails[0].to).toBe(email);
    expect(body).toMatchObject({ emailOrUserName: email, setPasswordLinkSent: true, mustChangePassword: false });
    expect(JSON.stringify(body)).not.toContain(token.split('.')[1]);

    // Stored hashed, limited to three days, and no password until the person picks one.
    const before = await row(userId);
    expect(before.hashedPassword).toBeNull();
    expect(before.passwordResetCodeHash).toMatch(/^\$2[aby]\$/);
    const hours = (before.passwordResetCodeExpiresAt!.getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(71);
    expect(hours).toBeLessThanOrEqual(72);
    await login(email).expect(401);

    await confirm(token).expect(204);
    await login(email).expect(200);
    expect((await row(userId)).userVerified).toBe(true);
  });

  it('works once, also when it is used twice at the same moment', async () => {
    for (let i = 0; i < 5; i++) {
      const { email, token } = await invite();
      const passwords = [`${PASSWORD}-first`, `${PASSWORD}-second`];
      const answers = await Promise.all(passwords.map((p) => confirm(token, p)));
      expect(answers.map((a) => a.status).sort()).toEqual([204, 400]);
      const winner = passwords[answers.findIndex((a) => a.status === 204)];
      await login(email, winner).expect(200);
      await confirm(token).expect(400);
    }
  });

  it('survives a password that is too weak, and a scanner that opens it', async () => {
    const { token } = await invite();
    await request(httpServer(app)).get('/auth/password-reset/confirm').query({ token }).expect(404);
    await request(httpServer(app)).head(`/auth/password-reset/confirm?token=${token}`).expect(404);
    const weak = await confirm(token, 'aaaaaaaaaaaa').expect(400);
    expect(weak.body).toMatchObject({ code: 'PASSWORD_TOO_WEAK' });
    await confirm(token).expect(204);
  });

  it('stops working when it expires, or when the account is closed', async () => {
    const expired = await invite();
    await ds.getRepository(User).update({ userId: expired.userId }, { passwordResetCodeExpiresAt: new Date(Date.now() - 1000) });
    await confirm(expired.token).expect(400);
    const closed = await invite();
    await ds.getRepository(User).update({ userId: closed.userId }, { isAccountActive: false });
    await confirm(closed.token).expect(400);
  });

  it('can be sent again, which ends the earlier link, but only until a password is set', async () => {
    const { userId, token } = await invite();
    const again = await post(`/admin/users/${userId}/set-password-link`).expect(200);
    expect(again.body).toEqual({ setPasswordLinkSent: true, mailSetUp: true });
    const second = tokenIn(mails[1]);
    await confirm(token).expect(400);
    await confirm(second).expect(204);
    const refused = await post(`/admin/users/${userId}/set-password-link`).expect(409);
    expect(refused.body).toMatchObject({ code: 'PASSWORD_ALREADY_SET' });
    await post('/admin/users/01a00000-0000-7000-8000-000000000000/set-password-link').expect(404);
  });

  it('ends a password that staff chose, with the sessions it opened (svc-907-02)', async () => {
    const { userId, email } = await invite();
    // As created before D35.
    await ds.getRepository(User).update({ userId }, { mustChangePassword: true, hashedPassword: await bcrypt.hash('chosen-by-staff', 4), passwordResetCodeHash: () => 'NULL' });
    const { accessToken } = jsonBody<{ accessToken: string }>(await login(email, 'chosen-by-staff').expect(200));
    const profile = (): request.Test => request(httpServer(app)).get('/auth/profile').set('Authorization', `Bearer ${accessToken}`);
    await profile().expect(200);

    await post(`/admin/users/${userId}/set-password-link`).expect(200);
    await login(email, 'chosen-by-staff').expect(401);
    await profile().expect(401);
    expect(await ds.getRepository(RefreshTokenSession).countBy({ user: { userId } })).toBe(0);

    await confirm(tokenIn(mails.at(-1)!)).expect(204);
    await login(email).expect(200);
    const org = await post('/organizations', { name: `Set by the person ${Date.now()}`, firstOwnerEmail: email }).expect(201);
    organizations.push(jsonBody<{ organizationId: string }>(org).organizationId);
  });

  it('never wipes a password that the person sets at the same moment', async () => {
    for (let i = 0; i < 5; i++) {
      const { userId, email, token } = await invite();
      const [set, again] = await Promise.all([confirm(token), post(`/admin/users/${userId}/set-password-link`)]);
      expect([
        [204, 409],
        [400, 200],
      ]).toContainEqual([set.status, again.status]);
      await login(email).expect(set.status === 204 ? 200 : 401);
    }
  });

  it('the account says whether the person has set a password, and says nothing else about it', async () => {
    const { userId, token } = await invite();
    const detail = async (): Promise<Record<string, unknown>> => jsonBody(await request(httpServer(app)).get(`/admin/users/${userId}`).set('Authorization', `Bearer ${staff.accessToken}`).expect(200));
    expect(await detail()).toMatchObject({ hasOwnPassword: false });
    await ds.getRepository(User).update({ userId }, { hashedPassword: 'chosen-by-staff', mustChangePassword: true });
    const staffChosen = await detail();
    expect(staffChosen).toMatchObject({ hasOwnPassword: false });
    expect(JSON.stringify(staffChosen)).not.toContain('chosen-by-staff');
    await confirm(token).expect(204);
    expect(await detail()).toMatchObject({ hasOwnPassword: true });
  });

  describe('of "Forgot password" (svc-973-03)', () => {
    const until = async (done: () => boolean | Promise<boolean>): Promise<void> => {
      while (!(await done())) await new Promise((resolve) => setTimeout(resolve, 20));
    };
    /** Asks for a link. The mail is on its way until `arrive` or `fail` is called. */
    const ask = async (email: string): Promise<{ token: string; arrive: () => void; fail: () => void }> => {
      let mail: SendMailParams | undefined;
      let arrive!: () => void;
      let fail!: () => void;
      const outcome = new Promise<void>((resolve, reject) => {
        arrive = resolve;
        fail = () => reject(new Error('no mail server'));
      });
      send.mockImplementationOnce((params) => {
        mail = params;
        return outcome;
      });
      await request(httpServer(app)).post('/auth/password-reset/request').send({ emailOrUserName: email }).expect(204);
      await until(() => mail !== undefined);
      return { token: tokenIn(mail!), arrive, fail };
    };
    const codeOf = async (userId: string): Promise<unknown> => (await row(userId)).passwordResetCodeHash;

    it('works from the moment that its mail can arrive, and only once', async () => {
      const { userId, email } = await invite();
      const link = await ask(email);
      await confirm(link.token).expect(204);
      link.arrive();
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(await codeOf(userId)).toBeNull();
      await confirm(link.token, `${PASSWORD}-2`).expect(400);
    });

    it('leaves the earlier one good until its mail went out', async () => {
      const { userId, email, token } = await invite();
      const before = await codeOf(userId);
      const failed = await ask(email);
      failed.fail();
      await until(async () => (await ds.query<unknown[]>(`SELECT 1 FROM password_link_codes_pending WHERE "userId" = $1`, [userId])).length === 0);
      await confirm(failed.token).expect(400);
      expect(await codeOf(userId)).toBe(before);

      const link = await ask(email);
      link.arrive();
      await until(async () => (await codeOf(userId)) !== before);
      await confirm(token).expect(400);
      await confirm(link.token).expect(204);
    });

    it('is the last one asked for, also when its mail goes out first', async () => {
      const { userId, email } = await invite();
      const before = await codeOf(userId);
      const [first, second] = [await ask(email), await ask(email)];
      second.arrive();
      await until(async () => (await codeOf(userId)) !== before);
      first.arrive();
      await new Promise((resolve) => setTimeout(resolve, 200));
      await confirm(first.token).expect(400);
      await confirm(second.token).expect(204);
    });

    it('stays good when an earlier mail goes out while its own is still on its way (svc-983-02)', async () => {
      const { userId, email } = await invite();
      const before = await codeOf(userId);
      const [first, second] = [await ask(email), await ask(email)];
      first.arrive();
      await until(async () => (await codeOf(userId)) !== before);
      await confirm(second.token).expect(204);
      second.arrive();
    });

    it.each(['before', 'after'])('works when its mail goes out in the middle of the confirmation, just %s the user is read (svc-983-01)', async (when) => {
      const { userId, email } = await invite();
      const before = await codeOf(userId);
      const link = await ask(email);
      const goesOut = async (): Promise<void> => {
        link.arrive();
        await until(async () => (await codeOf(userId)) !== before);
      };
      const users = app.get<Repository<User>>(getRepositoryToken(User), { strict: false });
      const read = users.findOne.bind(users);
      const spy = jest.spyOn(users, 'findOne').mockImplementationOnce(async (options) => {
        if (when === 'before') await goesOut();
        const user = await read(options);
        if (when === 'after') await goesOut();
        return user;
      });
      try {
        await confirm(link.token).expect(204);
        expect(spy).toHaveBeenCalledWith({ where: { userId, isAccountActive: true } });
      } finally {
        spy.mockRestore();
      }
    });

    it('ends when the person changes the password another way (svc-976-01)', async () => {
      const { userId, email, token } = await invite();
      await confirm(token).expect(204);
      const link = await ask(email);
      link.arrive();
      await until(async () => (await codeOf(userId)) !== null);
      const { accessToken } = jsonBody<{ accessToken: string }>(await login(email).expect(200));
      await request(httpServer(app))
        .post('/auth/change-password')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({ oldPassword: PASSWORD, newPassword: `${PASSWORD}-2` })
        .expect((res) => expect(res.status).toBeLessThan(300));
      await confirm(link.token, `${PASSWORD}-3`).expect(400);
      await login(email, `${PASSWORD}-2`).expect(200);
    });

    it('ends with a new one from staff, also while its mail is on its way', async () => {
      const { userId, email } = await invite();
      const link = await ask(email);
      await post(`/admin/users/${userId}/set-password-link`).expect(200);
      await confirm(link.token).expect(400);
      link.arrive();
      await new Promise((resolve) => setTimeout(resolve, 200));
      await confirm(link.token).expect(400);
      await confirm(tokenIn(mails.at(-1)!)).expect(204);
    });
  });

  it('is not sent to a closed account (svc-907-04)', async () => {
    const { userId } = await invite();
    await ds.getRepository(User).update({ userId }, { isAccountActive: false });
    const refused = await post(`/admin/users/${userId}/set-password-link`).expect(409);
    expect(refused.body).toMatchObject({ code: 'ACCOUNT_CLOSED' });
    expect(mails).toHaveLength(1);
  });

  it('wrong input is answered with 400 or 409, not 500 (svc-907-03)', async () => {
    for (const token of ['x.y', 'not-a-uuid.01a00000-0000-7000-8000-000000000000', '.x', 'x.']) await confirm(token).expect(400);
    const { userId } = await invite();
    const patch = (path: string, body: object): request.Test => request(httpServer(app)).patch(path).set('Authorization', `Bearer ${staff.accessToken}`).send(body);
    for (const body of [{ isAccountActive: null }, { name: null }]) await patch(`/admin/users/${userId}`, body).expect(400);
    const org = jsonBody<{ organizationId: string }>(await post('/organizations', { name: `Nulls ${Date.now()}` }).expect(201));
    organizations.push(org.organizationId);
    for (const body of [{ isActive: null }, { name: null }, { slug: null }, { flowFailureContacts: null }]) await patch(`/organizations/${org.organizationId}`, body).expect(400);
    for (let i = 0; i < 5; i++) {
      const emailOrUserName = newEmail();
      const answers = await Promise.all([1, 2].map(() => post('/admin/users', { emailOrUserName, name: 'Twice' })));
      expect(answers.map((a) => a.status).sort()).toEqual([201, 409]);
    }
  });

  it('is reported when the mail could not be sent, and the account can be sent another', async () => {
    send.mockRejectedValueOnce(new Error('SES is down'));
    const res = await post('/admin/users', { emailOrUserName: newEmail(), name: 'X' }).expect(201);
    expect(res.body).toMatchObject({ setPasswordLinkSent: false, mailSetUp: true });
    await post(`/admin/users/${jsonBody<{ userId: string }>(res).userId}/set-password-link`).expect(200);
    expect(mails).toHaveLength(1);
  });

  it('replaces the password that callers used to send, and they are told so', async () => {
    const emailOrUserName = newEmail();
    const refused = await post('/admin/users', { emailOrUserName, name: 'X', temporaryPassword: PASSWORD }).expect(400);
    expect(JSON.stringify(refused.body)).toContain('temporaryPassword is no longer accepted');
    expect(await ds.getRepository(User).countBy({ emailOrUserName })).toBe(0);
    expect(mails).toHaveLength(0);
  });

  it('a person who lost it can ask for a new one without staff; an unknown address gets the same answer', async () => {
    const { email } = await invite();
    const ask = (emailOrUserName: string): request.Test => request(httpServer(app)).post('/auth/password-reset/request').send({ emailOrUserName });
    const known = await ask(email);
    const unknown = await ask(`nobody-${Date.now()}@e2e.test`);
    expect([known.status, known.text]).toEqual([unknown.status, unknown.text]);
    for (let i = 0; i < 50 && mails.length < 2; i++) await new Promise((r) => setTimeout(r, 40));
    await confirm(tokenIn(mails[1])).expect(204);
    await login(email).expect(200);
  });

  it('an account whose password staff still know cannot be named first owner', async () => {
    const { userId, email } = await invite();
    await ds.getRepository(User).update({ userId }, { mustChangePassword: true, hashedPassword: 'chosen-by-staff' });
    const refused = await post('/organizations', { name: `Known password ${Date.now()}`, firstOwnerEmail: email }).expect(422);
    expect(refused.body).toMatchObject({ code: 'FIRST_OWNER_HAS_STAFF_PASSWORD' });
  });
});
