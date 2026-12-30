import { ConflictException, Logger } from '@nestjs/common';
import { Organization } from '@kineticflux/shared-dto';
import type { EntityManager, Repository } from 'typeorm';
import { ALLOW_MULTIPLE_ORGANIZATIONS_ENV, OrganizationLimitService } from './organizationLimit.service.js';

/** That two requests at the same moment give one organization is shown on a real Postgres in organizationLimit.int-spec.ts. */
describe('OrganizationLimitService', () => {
  const before = process.env[ALLOW_MULTIPLE_ORGANIZATIONS_ENV];
  let warn: jest.SpiedFunction<Logger['warn']>;

  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (before === undefined) delete process.env[ALLOW_MULTIPLE_ORGANIZATIONS_ENV];
    else process.env[ALLOW_MULTIPLE_ORGANIZATIONS_ENV] = before;
  });

  function build(setting: string | undefined, organizations: number) {
    if (setting === undefined) delete process.env[ALLOW_MULTIPLE_ORGANIZATIONS_ENV];
    else process.env[ALLOW_MULTIPLE_ORGANIZATIONS_ENV] = setting;
    const steps: string[] = [];
    const count = jest.fn(() => Promise.resolve(organizations));
    const repo = { count, exists: () => Promise.resolve(organizations > 0) } as unknown as Repository<Organization>;
    const em = {
      query: (sql: string) => Promise.resolve(void steps.push(sql)),
      exists: () => {
        steps.push('exists');
        return Promise.resolve(organizations > 0);
      },
    } as unknown as EntityManager;
    return { service: new OrganizationLimitService(repo), em, steps, count };
  }

  it('is on when nothing is set: a second organization is refused with a stable code, after taking the lock', async () => {
    const { service, em, steps } = build(undefined, 1);
    const refusal = await service.assertRoomForOne(em).catch((err: unknown) => err);
    expect(refusal).toBeInstanceOf(ConflictException);
    expect((refusal as ConflictException).getResponse()).toEqual({ code: 'SINGLE_ORGANIZATION_ONLY', message: expect.stringMatching(/Use the existing organization, or delete it.*ALLOW_MULTIPLE_ORGANIZATIONS=true/) as string });
    expect(steps).toEqual([expect.stringContaining('pg_advisory_xact_lock'), 'exists']);
  });

  it('lets the first organization through', async () => {
    const { service, em } = build('false', 0);
    await expect(service.assertRoomForOne(em)).resolves.toBeUndefined();
  });

  it('lets every organization through when several are allowed', async () => {
    const { service, em, steps } = build('true', 5);
    await expect(service.assertRoomForOne(em)).resolves.toBeUndefined();
    expect(steps).toEqual([]);
  });

  it('refuses to start with a value that is neither true nor false', () => {
    expect(() => build('yes', 0)).toThrow('Invalid ALLOW_MULTIPLE_ORGANIZATIONS="yes"');
  });

  it.each([
    ['false', 0, { multipleAllowed: false, available: true }],
    ['false', 1, { multipleAllowed: false, available: false }],
    ['true', 1, { multipleAllowed: true, available: true }],
  ])('tells clients, with the setting %s and %i organizations: %j', async (setting, organizations, expected) => {
    await expect(build(setting, organizations).service.creation()).resolves.toEqual(expected);
  });

  it('warns once at the start when several exist and the setting is off', async () => {
    await build('false', 3).service.onApplicationBootstrap();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/has 3 organizations.*keep working.*ALLOW_MULTIPLE_ORGANIZATIONS/));
  });

  it.each([
    ['false', 0],
    ['false', 1],
    ['true', 3],
  ])('does not warn with the setting %s and %i organizations', async (setting, organizations) => {
    await build(setting, organizations).service.onApplicationBootstrap();
    expect(warn).not.toHaveBeenCalled();
  });

  it('starts all the same when they cannot be counted', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { service, count } = build('false', 1);
    count.mockRejectedValueOnce(new Error('replica down'));
    await expect(service.onApplicationBootstrap()).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledTimes(1);
  });
});
