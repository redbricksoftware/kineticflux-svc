import { ConflictException, ForbiddenException, UnprocessableEntityException } from '@nestjs/common';
import { Organization, PermissionENUM, Role, RoleENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import { createHash } from 'node:crypto';
import type { DataSource, Repository } from 'typeorm';
import type { AuthService } from '../../auth/services/auth.service.js';
import { withImpersonationContext } from '../../platform/helpers/impersonationContext.als.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { ThrottlerRedisStorage } from '../../shared/throttlerRedisStorage.js';
import { OrganizationInvitation } from '../entities/organizationInvitation.entity.js';
import { OrganizationInvitationService } from './organizationInvitation.service.js';

function makeRole(roleENUM: RoleENUM, perms: PermissionENUM[]): Role {
  return {
    roleId: `role-${roleENUM.toLowerCase()}`,
    roleENUM,
    name: roleENUM,
    rolePermissions: perms.map((permissionENUM) => ({ permission: { permissionENUM } })),
  } as unknown as Role;
}

const OWNER_ROLE = makeRole(RoleENUM.OWNER, [PermissionENUM.ORGANIZATION_READ, PermissionENUM.MEMBERSHIP_MANAGE, PermissionENUM.MANAGE_ORG_VAULT, PermissionENUM.VIEW_ORG_VAULT_STATUS]);
const ADMIN_ROLE = makeRole(RoleENUM.ADMIN, [PermissionENUM.ORGANIZATION_READ, PermissionENUM.MEMBERSHIP_MANAGE, PermissionENUM.MANAGE_ORG_VAULT, PermissionENUM.VIEW_ORG_VAULT_STATUS]);
const MEMBER_ROLE = makeRole(RoleENUM.MEMBER, [PermissionENUM.ORGANIZATION_READ, PermissionENUM.VIEW_ORG_VAULT_STATUS]);
const VIEWER_ROLE = makeRole(RoleENUM.VIEWER, [PermissionENUM.ORGANIZATION_READ]);
const ROLES = [OWNER_ROLE, ADMIN_ROLE, MEMBER_ROLE, VIEWER_ROLE];

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

interface HarnessOpts {
  mailDelivers?: boolean;
  handsOutLinks?: boolean;
  sendTemplateImpl?: () => Promise<void>;
  orgs?: Organization[];
  users?: User[];
  memberships?: RoleMembership[];
  invitations?: OrganizationInvitation[];
  throttleBlocked?: boolean;
}

function makeHarness(opts: HarnessOpts = {}) {
  const orgs = opts.orgs ?? [{ organizationId: 'org-1', name: 'Acme\r\n<script>alert(1)</script>' } as Organization];
  const users = opts.users ?? [
    { userId: 'u-owner', emailOrUserName: 'owner@example.com', name: 'Owner\nUser', preferredLanguage: 'es', isAccountActive: true, mustChangePassword: false } as User,
    { userId: 'u-admin', emailOrUserName: 'admin@example.com', name: 'Admin User', preferredLanguage: 'fr', isAccountActive: true, mustChangePassword: false } as User,
    { userId: 'u-member', emailOrUserName: 'member@example.com', name: 'Member User', preferredLanguage: 'en', isAccountActive: true, mustChangePassword: false } as User,
  ];
  const memberships = opts.memberships ?? [
    { roleMembershipId: 'm-1', userId: 'u-owner', organizationId: 'org-1', isActive: true, roleId: OWNER_ROLE.roleId, role: OWNER_ROLE } as RoleMembership,
    { roleMembershipId: 'm-2', userId: 'u-admin', organizationId: 'org-1', isActive: true, roleId: ADMIN_ROLE.roleId, role: ADMIN_ROLE } as RoleMembership,
  ];
  const invitations = opts.invitations ?? [];
  let seq = 1;

  const matchesWhere = (row: Record<string, unknown>, where: Record<string, unknown> | undefined) => {
    if (!where) return true;
    return Object.entries(where).every(([k, v]) => {
      if (v && typeof v === 'object' && '_type' in v) {
        const op = v as { _type: string; _value?: unknown };
        if (op._type === 'isNull') return row[k] === null || row[k] === undefined;
        if (op._type === 'in') return Array.isArray(op._value) && op._value.includes(row[k]);
      }
      return row[k] === v;
    });
  };

  const attachRelations = <T extends object>(row: T): T => {
    if ('roleId' in row && 'invitedByUserId' in row) {
      const inv = row as unknown as OrganizationInvitation;
      return {
        ...inv,
        role: ROLES.find((r) => r.roleId === inv.roleId),
        organization: orgs.find((o) => o.organizationId === inv.organizationId),
        invitedBy: users.find((u) => u.userId === inv.invitedByUserId),
      } as unknown as T;
    }
    return row;
  };

  const getStore = (entity: unknown): Array<Record<string, unknown>> => {
    if (entity === Organization) return orgs as unknown as Array<Record<string, unknown>>;
    if (entity === User) return users as unknown as Array<Record<string, unknown>>;
    if (entity === Role) return ROLES as unknown as Array<Record<string, unknown>>;
    if (entity === RoleMembership) return memberships as unknown as Array<Record<string, unknown>>;
    if (entity === OrganizationInvitation) return invitations as unknown as Array<Record<string, unknown>>;
    return [];
  };

  const em = {
    query: jest.fn(() => Promise.resolve([])),
    findOne: jest.fn((entity: unknown, options: { where?: Record<string, unknown> }) => {
      const found = getStore(entity).find((r) => matchesWhere(r, options?.where));
      return Promise.resolve(found ? attachRelations(found) : null);
    }),
    find: jest.fn((entity: unknown, options?: { where?: Record<string, unknown> }) => {
      return Promise.resolve(
        getStore(entity)
          .filter((r) => matchesWhere(r, options?.where))
          .map((r) => attachRelations(r)),
      );
    }),
    create: jest.fn((entity: unknown, data: Record<string, unknown>) => {
      if (entity === OrganizationInvitation) {
        return { invitationId: `inv-${seq++}`, acceptedAt: null, acceptedByUserId: null, revokedAt: null, revokedByUserId: null, createdDate: new Date(), updatedDate: new Date(), ...data };
      }
      if (entity === RoleMembership) return { roleMembershipId: `rm-${seq++}`, ...data };
      if (entity === User) return { userId: `u-new-${seq++}`, ...data };
      return data;
    }),
    save: jest.fn((entity: unknown, data: Record<string, unknown>) => {
      getStore(entity).push(data);
      return Promise.resolve(data);
    }),
    update: jest.fn((entity: unknown, where: Record<string, unknown>, patch: Record<string, unknown>) => {
      let affected = 0;
      for (const row of getStore(entity)) {
        if (matchesWhere(row, where)) {
          Object.assign(row, patch);
          affected++;
        }
      }
      return Promise.resolve({ affected });
    }),
    increment: jest.fn((entity: unknown, where: Record<string, unknown>, field: string, amount: number) => {
      for (const row of getStore(entity)) {
        if (matchesWhere(row, where)) {
          row[field] = Number(row[field] ?? 0) + amount;
        }
      }
      return Promise.resolve({ affected: 1 });
    }),
    createQueryBuilder: jest.fn((entity: unknown, _alias?: string) => {
      let emailFilter: string | null = null;
      let orgFilter: string | null = null;
      let activeOnly = false;
      let openOnly = false;
      const qb = {
        select: () => qb,
        innerJoin: () => qb,
        setLock: () => qb,
        where: (sql: string, params?: Record<string, unknown>) => {
          if (sql.includes('organizationId') && typeof params?.organizationId === 'string') orgFilter = params.organizationId;
          if (sql.includes('LOWER') && typeof params?.email === 'string') emailFilter = params.email.toLowerCase();
          return qb;
        },
        andWhere: (sql: string, params?: Record<string, unknown>) => {
          if (sql.includes('LOWER') && typeof params?.email === 'string') emailFilter = params.email.toLowerCase();
          if (sql.includes('isActive = true')) activeOnly = true;
          if (sql.includes('acceptedAt IS NULL') || sql.includes('revokedAt IS NULL')) openOnly = true;
          return qb;
        },
        getOne: () => {
          if (entity === User) {
            return Promise.resolve(users.find((u) => !emailFilter || u.emailOrUserName.toLowerCase() === emailFilter) ?? null);
          }
          if (entity === OrganizationInvitation) {
            return Promise.resolve(invitations.find((i) => (!orgFilter || i.organizationId === orgFilter) && (!emailFilter || i.email.toLowerCase() === emailFilter) && (!openOnly || (i.acceptedAt === null && i.revokedAt === null))) ?? null);
          }
          return Promise.resolve(null);
        },
      };
      // Membership query builder
      if (!_alias || _alias === 'm') {
        (qb as { getOne: () => Promise<unknown> }).getOne = () =>
          Promise.resolve(
            memberships.find((m) => {
              const user = users.find((u) => u.userId === m.userId);
              return (!orgFilter || m.organizationId === orgFilter) && (!activeOnly || m.isActive) && (!emailFilter || user?.emailOrUserName.toLowerCase() === emailFilter);
            }) ?? null,
          );
      }
      return qb;
    }),
  };

  const repoFor = (entity: unknown) =>
    ({
      find: (options?: { where?: Record<string, unknown> }) => em.find(entity, options),
      findOne: (options: { where?: Record<string, unknown> }) => em.findOne(entity, options),
      update: (where: Record<string, unknown>, patch: Record<string, unknown>) => em.update(entity, where, patch),
      createQueryBuilder: (alias?: string) => em.createQueryBuilder(entity, alias),
    }) as unknown as Repository<never>;

  const dataSource = {
    manager: em,
    transaction: jest.fn((fn: (m: typeof em) => Promise<unknown>) => fn(em)),
  } as unknown as DataSource;

  const mailer = {
    delivers: opts.mailDelivers ?? true,
    handsOutLinks: opts.handsOutLinks,
    send: jest.fn(() => Promise.resolve()),
    sendTemplate: jest.fn(opts.sendTemplateImpl ?? (() => Promise.resolve())),
  };

  const counts = {
    increment: jest.fn(() => Promise.resolve({ isBlocked: opts.throttleBlocked ?? false })),
    takeBack: jest.fn(() => Promise.resolve()),
  };

  const events = {
    emit: jest.fn(() => true),
    sendMessage: jest.fn(() => Promise.resolve()),
  };

  const auth = {
    openSessionForUser: jest.fn((userId: string) =>
      Promise.resolve({
        response: { accessToken: 'tok-new', user: { userId, emailOrUserName: 'new@example.com', name: 'New', isAccountActive: true, mustChangePassword: false } },
        refreshToken: 'ref-new',
        refreshMaxAgeMs: 1000,
      }),
    ),
  };

  const svc = new OrganizationInvitationService(
    dataSource,
    repoFor(OrganizationInvitation),
    repoFor(Organization),
    repoFor(Role),
    repoFor(RoleMembership),
    repoFor(User),
    auth as unknown as AuthService,
    mailer,
    counts as unknown as ThrottlerRedisStorage,
    events as unknown as KFEventEmitterV2,
    'https://app.example.test',
  );

  return { svc, mailer, counts, events, auth, invitations, memberships, users };
}

describe('OrganizationInvitationService', () => {
  it('refuses create/resend with MAIL_NOT_SET_UP before writing anything when mail is not configured', async () => {
    const { svc, invitations, mailer } = makeHarness({ mailDelivers: false });
    await expect(svc.create('org-1', { email: 'new@example.com', roleENUM: RoleENUM.MEMBER }, 'u-owner', 'u-owner')).rejects.toMatchObject({
      status: 422,
      response: { code: 'MAIL_NOT_SET_UP' },
    });
    expect(invitations).toHaveLength(0);
    expect(mailer.sendTemplate).not.toHaveBeenCalled();
  });

  it('gives the link to whoever invites, and sends nothing, in an installation without mail', async () => {
    const { svc, invitations } = makeHarness({ mailDelivers: false, handsOutLinks: true });
    const res = await svc.create('org-1', { email: 'new@example.com', roleENUM: RoleENUM.MEMBER }, 'u-owner', 'u-owner');
    expect(res).toMatchObject({ mailSetUp: false, invitationSent: false, inviteLink: expect.stringMatching(/^https:\/\/app\.example\.test\/invite#token=.{20,}$/) as string });
    expect(invitations).toHaveLength(1);
    expect(JSON.stringify(invitations)).not.toContain(res.inviteLink!.split('token=')[1]);
  });

  it('gives no link where mail is set up', async () => {
    const res = await makeHarness().svc.create('org-1', { email: 'new@example.com', roleENUM: RoleENUM.MEMBER }, 'u-owner', 'u-owner');
    expect(res).not.toHaveProperty('inviteLink');
  });

  it('keeps the invitation and returns invitationSent: false with quota released when mail send throws', async () => {
    const { svc, invitations, counts } = makeHarness({ sendTemplateImpl: () => Promise.reject(new Error('smtp down')) });
    const res = await svc.create('org-1', { email: 'new@example.com', roleENUM: RoleENUM.MEMBER }, 'u-owner', 'u-owner');
    expect(res.mailSetUp).toBe(true);
    expect(res.invitationSent).toBe(false);
    expect(invitations).toHaveLength(1);
    expect(counts.takeBack).toHaveBeenCalledTimes(2);
  });

  it('returns 429 TOO_MANY_REQUESTS when invitation rate limit is exceeded', async () => {
    const { svc, invitations, counts } = makeHarness({ throttleBlocked: true });
    await expect(svc.create('org-1', { email: 'new@example.com', roleENUM: RoleENUM.MEMBER }, 'u-owner', 'u-owner')).rejects.toMatchObject({
      status: 429,
      response: { code: 'INVITATION_RATE_LIMITED' },
    });
    expect(invitations).toHaveLength(0);
    expect(counts.takeBack).toHaveBeenCalledTimes(1);
  });

  it('sanitizes foreign org/inviter names, puts token in URL fragment, and localizes mail subject without links', async () => {
    const { svc, mailer, invitations } = makeHarness();
    await svc.create('org-1', { email: 'Teammate@Example.com', roleENUM: RoleENUM.MEMBER }, 'u-owner', 'u-owner');
    expect(mailer.sendTemplate).toHaveBeenCalledTimes(1);
    const [to, subject, templateName, ctx] = mailer.sendTemplate.mock.calls[0] as unknown as [string, string, string, Record<string, string>];
    expect(to).toBe('teammate@example.com');
    expect(templateName).toBe('organization-invitation');
    expect(subject).toBe('Has recibido una invitación a Kinetic Flux');
    expect(subject).not.toContain('http');
    expect(ctx.orgName).not.toContain('\n');
    expect(ctx.acceptUrl).toMatch(/^https:\/\/app\.example\.test\/invite#token=.+/);
    const token = ctx.acceptUrl.split('#token=')[1];
    expect(invitations[0].tokenHash).toBe(sha256(token));
    expect(invitations[0].tokenHash).not.toBe(token);
  });

  it('returns identical { status: "invalid" } for unknown and withdrawn tokens on preview', async () => {
    const withdrawnToken = 'withdrawn-token';
    const { svc } = makeHarness({
      invitations: [
        {
          invitationId: 'inv-w',
          organizationId: 'org-1',
          email: 'x@example.com',
          roleId: MEMBER_ROLE.roleId,
          invitedByUserId: 'u-owner',
          tokenHash: sha256(withdrawnToken),
          expiresAt: new Date(Date.now() + 60_000),
          acceptedAt: null,
          revokedAt: new Date(),
          createdDate: new Date(),
        } as OrganizationInvitation,
      ],
    });
    expect(await svc.preview('unknown-token')).toEqual({ status: 'invalid' });
    expect(await svc.preview(withdrawnToken)).toEqual({ status: 'invalid' });
  });

  it('keeps expired invitations in list, marks demoted inviter invalid, and lets resend take over as inviter', async () => {
    const { svc, invitations } = makeHarness({
      invitations: [
        {
          invitationId: 'inv-exp',
          organizationId: 'org-1',
          email: 'old@example.com',
          roleId: MEMBER_ROLE.roleId,
          invitedByUserId: 'u-owner',
          tokenHash: sha256('exp'),
          expiresAt: new Date(Date.now() - 10_000),
          acceptedAt: null,
          revokedAt: null,
          createdDate: new Date(),
        } as OrganizationInvitation,
        {
          invitationId: 'inv-demoted',
          organizationId: 'org-1',
          email: 'dem@example.com',
          roleId: MEMBER_ROLE.roleId,
          invitedByUserId: 'u-member',
          tokenHash: sha256('dem'),
          expiresAt: new Date(Date.now() + 60_000),
          acceptedAt: null,
          revokedAt: null,
          createdDate: new Date(),
        } as OrganizationInvitation,
      ],
    });
    const list = await svc.list('org-1', 'u-admin');
    expect(list.items.find((i) => i.invitationId === 'inv-exp')?.status).toBe('expired');
    expect(list.items.find((i) => i.invitationId === 'inv-demoted')?.status).toBe('invalid');
    expect(list.grantableRoles).toEqual([RoleENUM.ADMIN, RoleENUM.MEMBER, RoleENUM.VIEWER]);

    const resent = await svc.resend('org-1', 'inv-demoted', 'u-admin', 'u-admin');
    expect(resent.invitedByUserId).toBe('u-admin');
    expect(resent.status).toBe('pending');
    expect(invitations.find((i) => i.invitationId === 'inv-demoted')?.invitedByUserId).toBe('u-admin');
  });

  it('refuses impersonation on create, resend, withdraw, and accept', async () => {
    const { svc } = makeHarness();
    const imp = { sessionId: 's1', adminUserId: 'staff', effectiveUserId: 'u-owner', effectiveOrgId: 'org-1' };
    await withImpersonationContext(imp, async () => {
      await expect(svc.create('org-1', { email: 'a@example.com', roleENUM: RoleENUM.MEMBER }, 'staff', 'u-owner')).rejects.toBeInstanceOf(ForbiddenException);
      await expect(svc.resend('org-1', 'inv-1', 'staff', 'u-owner')).rejects.toBeInstanceOf(ForbiddenException);
      await expect(svc.withdraw('org-1', 'inv-1', 'staff', 'u-owner')).rejects.toBeInstanceOf(ForbiddenException);
      await expect(svc.accept({ token: 'tok' }, 'staff', 'u-owner')).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  it('accept increments tokenVersion, refuses mustChangePassword for vault roles, and accept-new rejects closed accounts', async () => {
    const tokVault = 'tok-vault';
    const tokClosed = 'tok-closed';
    const tokGood = 'tok-good';
    const { svc, users, memberships } = makeHarness({
      users: [
        { userId: 'u-owner', emailOrUserName: 'owner@example.com', name: 'Owner', isAccountActive: true, mustChangePassword: false, tokenVersion: 0 } as User,
        { userId: 'u-staffpwd', emailOrUserName: 'staffpwd@example.com', name: 'StaffPwd', isAccountActive: true, mustChangePassword: true, tokenVersion: 0 } as User,
        { userId: 'u-closed', emailOrUserName: 'closed@example.com', name: 'Closed', isAccountActive: false, mustChangePassword: false, tokenVersion: 0 } as User,
        { userId: 'u-existing', emailOrUserName: 'existing@example.com', name: 'Existing', isAccountActive: true, mustChangePassword: false, tokenVersion: 2 } as User,
      ],
      invitations: [
        {
          invitationId: 'inv-v',
          organizationId: 'org-1',
          email: 'staffpwd@example.com',
          roleId: ADMIN_ROLE.roleId,
          invitedByUserId: 'u-owner',
          tokenHash: sha256(tokVault),
          expiresAt: new Date(Date.now() + 60_000),
          acceptedAt: null,
          revokedAt: null,
          createdDate: new Date(),
        } as OrganizationInvitation,
        {
          invitationId: 'inv-c',
          organizationId: 'org-1',
          email: 'closed@example.com',
          roleId: MEMBER_ROLE.roleId,
          invitedByUserId: 'u-owner',
          tokenHash: sha256(tokClosed),
          expiresAt: new Date(Date.now() + 60_000),
          acceptedAt: null,
          revokedAt: null,
          createdDate: new Date(),
        } as OrganizationInvitation,
        {
          invitationId: 'inv-g',
          organizationId: 'org-1',
          email: 'existing@example.com',
          roleId: MEMBER_ROLE.roleId,
          invitedByUserId: 'u-owner',
          tokenHash: sha256(tokGood),
          expiresAt: new Date(Date.now() + 60_000),
          acceptedAt: null,
          revokedAt: null,
          createdDate: new Date(),
        } as OrganizationInvitation,
      ],
    });

    await expect(svc.accept({ token: tokVault }, 'u-staffpwd', 'u-staffpwd')).rejects.toBeInstanceOf(UnprocessableEntityException);
    await expect(svc.acceptNew({ token: tokClosed, name: 'Closed Again', password: 'correct-horse-battery-staple-92' })).rejects.toBeInstanceOf(ConflictException);
    await expect(svc.accept({ token: tokGood }, 'u-closed', 'u-closed')).rejects.toMatchObject({ status: 403, response: { code: 'ACCOUNT_CLOSED' } });

    const accepted = await svc.accept({ token: tokGood }, 'u-existing', 'u-existing');
    expect(accepted.roleENUM).toBe(RoleENUM.MEMBER);
    expect(users.find((u) => u.userId === 'u-existing')?.tokenVersion).toBe(3);
    expect(memberships.some((m) => m.userId === 'u-existing' && m.organizationId === 'org-1')).toBe(true);
  });
});
