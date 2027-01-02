import { ConflictException, ForbiddenException, Logger } from '@nestjs/common';
import { Role, RoleENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import type { DataSource, EntityManager } from 'typeorm';
import type { AuthService } from '../../auth/services/auth.service.js';
import type { OrganizationService } from '../../organization/services/organization.service.js';
import type { PlatformAuditLogService } from '../../platform/services/platformAuditLog.service.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { FirstAccountService } from './firstAccount.service.js';

const CODE = 'c0de'.repeat(8);
const ACCOUNT = { code: CODE, email: ' Ada@Example.com ', name: 'Ada', password: 'correct-horse-battery-staple-42', organizationName: 'Example Company' };

describe('FirstAccountService', () => {
  const env = { ...process.env };
  let hasUsers: boolean;
  let saved: Array<[unknown, Record<string, unknown>]>;
  const createFor = jest.fn();
  const openSessionForUser = jest.fn();
  const auditPlatformAction = jest.fn();

  const service = (): FirstAccountService => {
    const em = {
      query: jest.fn(),
      exists: () => Promise.resolve(hasUsers),
      create: (_: unknown, values: object) => values,
      save: (entity: unknown, values: Record<string, unknown>) => {
        saved.push([entity, values]);
        return Promise.resolve({ userId: 'user-1', ...values });
      },
      findOneByOrFail: (_: typeof Role, { roleENUM }: { roleENUM: RoleENUM }) => Promise.resolve({ roleId: `role-${roleENUM}` }),
    } as unknown as EntityManager;
    const dataSource = { manager: em, transaction: <T>(work: (m: EntityManager) => Promise<T>) => work(em) } as unknown as DataSource;
    return new FirstAccountService(
      dataSource,
      { createFor, announceCreated: jest.fn() } as unknown as OrganizationService,
      { openSessionForUser } as unknown as AuthService,
      { auditPlatformAction } as unknown as PlatformAuditLogService,
      { emit: jest.fn() } as unknown as KFEventEmitterV2,
      'https://flows.example.com/',
    );
  };

  beforeEach(() => {
    process.env = { ...env, FIRST_ACCOUNT_CODE: CODE };
    delete process.env.ALLOW_MULTIPLE_ORGANIZATIONS;
    hasUsers = false;
    saved = [];
    createFor.mockReset().mockResolvedValue({ organizationId: 'org-1' });
    openSessionForUser.mockReset().mockResolvedValue('session');
    auditPlatformAction.mockReset();
  });
  afterAll(() => {
    process.env = env;
  });

  it('makes an account that runs the installation and owns its organization, and signs it in', async () => {
    await expect(service().create(ACCOUNT)).resolves.toBe('session');
    expect(saved[0]).toEqual([User, expect.objectContaining({ emailOrUserName: 'ada@example.com', userVerified: true })]);
    expect(JSON.stringify(saved)).not.toContain(ACCOUNT.password);
    expect(createFor).toHaveBeenCalledWith(expect.anything(), 'Example Company', 'user-1');
    expect(saved[1]).toEqual([RoleMembership, expect.objectContaining({ userId: 'user-1', roleId: `role-${RoleENUM.SUPER_ADMIN}`, organizationId: null })]);
    expect(auditPlatformAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'installation.first_account.created' }), expect.anything());
  });

  it('does nothing without the right code', async () => {
    for (const code of ['', 'wrong', CODE.slice(1), `${CODE}0`]) await expect(service().create({ ...ACCOUNT, code })).rejects.toBeInstanceOf(ForbiddenException);
    delete process.env.FIRST_ACCOUNT_CODE;
    await expect(service().create({ ...ACCOUNT, code: '' })).rejects.toBeInstanceOf(ForbiddenException);
    expect(saved).toEqual([]);
  });

  it('does nothing when there is an account, also with the right code', async () => {
    hasUsers = true;
    await expect(service().create(ACCOUNT)).rejects.toBeInstanceOf(ConflictException);
    expect(saved).toEqual([]);
  });

  it('refuses a weak password before anything is saved', async () => {
    await expect(service().create({ ...ACCOUNT, password: 'password' })).rejects.toThrow();
    expect(saved).toEqual([]);
  });

  it('writes the link to the log for as long as it is needed', async () => {
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
    await service().onApplicationBootstrap();
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`https://flows.example.com/setup#code=${CODE}`));
    log.mockClear();
    hasUsers = true;
    await service().onApplicationBootstrap();
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it('refuses a short code, and an installation with several organizations', () => {
    process.env.FIRST_ACCOUNT_CODE = 'short';
    expect(service).toThrow(/at least 20 characters/);
    process.env.FIRST_ACCOUNT_CODE = CODE;
    process.env.ALLOW_MULTIPLE_ORGANIZATIONS = 'true';
    expect(service).toThrow(/one organization/);
  });
});
