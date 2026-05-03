import { ConflictException, NotFoundException } from '@nestjs/common';
import { Organization, RoleMembership } from '@integrationbuilder/shared-dto';
import { PermissionENUM } from '@integrationbuilder/shared-dto';
import { Repository } from 'typeorm';
import { OrganizationService } from './organization.service';

function matchWhere(row: any, where: any): boolean {
  return Object.entries(where).every(([k, v]: [string, any]) => {
    if (v && typeof v === 'object' && '_type' in v && v._type === 'in') {
      return Array.isArray(v._value) && v._value.includes(row[k]);
    }
    return row[k] === v;
  });
}

function repoStub<T>(rows: T[]): Repository<T> & { rows: T[] } {
  const out: any = { rows };
  out.find = jest.fn(async (opts?: any) => {
    if (!opts?.where) return rows;
    return rows.filter((r: any) => matchWhere(r, opts.where));
  });
  out.findOne = jest.fn(
    async (opts: any) =>
      rows.find((r: any) => matchWhere(r, opts.where)) ?? null,
  );
  out.save = jest.fn(async (e: any) => {
    rows.push(e);
    return e;
  });
  out.create = jest.fn((d: any) => ({ ...d }));
  out.update = jest.fn(async () => ({ affected: 1 }));
  out.softDelete = jest.fn(async () => ({ affected: 1 }));
  return out;
}

describe('OrganizationService', () => {
  const orgs: Organization[] = [
    {
      organizationId: 'org-A',
      name: 'A',
      slug: 'a',
      isActive: true,
    } as Organization,
    {
      organizationId: 'org-B',
      name: 'B',
      slug: 'b',
      isActive: true,
    } as Organization,
  ];

  function build(orgsArg = orgs, memberships: RoleMembership[] = []) {
    const orgRepo = repoStub<Organization>([]);
    const orgReadRepo = repoStub<Organization>(orgsArg);
    const membershipReadRepo = repoStub<RoleMembership>(memberships);
    const sut = new OrganizationService(
      orgRepo,
      orgReadRepo,
      membershipReadRepo,
    );
    return { sut, orgRepo, orgReadRepo };
  }

  it('list returns ALL orgs when user has PLATFORM_ADMIN platform-level perm', async () => {
    const { sut } = build();
    const out = await sut.list({
      sub: 'u1',
      username: 'a@b',
      tokenVersion: 0,
      userPermissions: [
        { organizationId: null, permissions: [PermissionENUM.PLATFORM_ADMIN] },
      ],
    });
    expect(out.map((o) => o.organizationId)).toEqual(['org-A', 'org-B']);
  });

  it('list returns ONLY orgs the user has active membership in', async () => {
    const memberships: RoleMembership[] = [
      { userId: 'u1', organizationId: 'org-B', isActive: true },
    ];
    const { sut } = build(orgs, memberships);
    const out = await sut.list({
      sub: 'u1',
      username: 'a@b',
      tokenVersion: 0,
      userPermissions: [
        {
          organizationId: 'org-B',
          permissions: [PermissionENUM.ORGANIZATION_READ],
        },
      ],
    });
    expect(out.map((o) => o.organizationId)).toEqual(['org-B']);
  });

  it('get throws 404 when missing', async () => {
    const { sut } = build([]);
    await expect(sut.get('missing')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('create derives slug from name when omitted', async () => {
    const orgRepo = repoStub<Organization>([]);
    const orgReadRepo = repoStub<Organization>([]);
    const membershipReadRepo = repoStub<RoleMembership>([]);
    const sut = new OrganizationService(
      orgRepo,
      orgReadRepo,
      membershipReadRepo,
    );

    await sut.create({ name: 'Acme  Co' });

    const saved = (orgRepo.save as jest.Mock).mock.calls[0][0];
    expect(saved.slug).toBe('acme-co');
    expect(saved.name).toBe('Acme  Co');
  });

  it('create throws Conflict on slug collision', async () => {
    const { sut } = build([
      { organizationId: 'org-A', slug: 'acme', name: 'X' } as Organization,
    ]);
    await expect(
      sut.create({ name: 'Whatever', slug: 'acme' }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('softDelete delegates to repo.softDelete', async () => {
    const orgRepo = repoStub<Organization>([]);
    const orgReadRepo = repoStub<Organization>([
      { organizationId: 'org-A' } as Organization,
    ]);
    const membershipReadRepo = repoStub<RoleMembership>([]);
    const sut = new OrganizationService(
      orgRepo,
      orgReadRepo,
      membershipReadRepo,
    );
    await sut.softDelete('org-A');
    expect(orgRepo.softDelete).toHaveBeenCalledWith({
      organizationId: 'org-A',
    });
  });
});
