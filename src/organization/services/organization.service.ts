import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  CreateOrganizationDTO,
  Organization,
  PermissionENUM,
  RoleMembership,
  UpdateOrganizationDTO,
} from '@integrationbuilder/shared-dto';
import { In, Repository } from 'typeorm';
import type { RequestUser } from '../../auth/decorators/user.decorator';

const PLATFORM_VIEW_PERMS: ReadonlySet<PermissionENUM> = new Set([
  PermissionENUM.PLATFORM_ADMIN,
  PermissionENUM.SUPER_ADMIN_SUPER_ADMIN,
]);

function deriveSlug(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

@Injectable()
export class OrganizationService {
  constructor(
    @InjectRepository(Organization)
    private readonly orgRepo: Repository<Organization>,
    @InjectRepository(Organization, 'read')
    private readonly orgReadRepo: Repository<Organization>,
    @InjectRepository(RoleMembership, 'read')
    private readonly membershipReadRepo: Repository<RoleMembership>,
  ) {}

  async list(user: RequestUser): Promise<Organization[]> {
    const isPlatform = (user.userPermissions ?? []).some(
      (e) =>
        e.organizationId === null &&
        e.permissions.some((p) => PLATFORM_VIEW_PERMS.has(p)),
    );
    if (isPlatform) return this.orgReadRepo.find();

    const memberships = await this.membershipReadRepo.find({
      where: { userId: user.sub, isActive: true },
    });
    const orgIds = Array.from(
      new Set(
        memberships
          .map((m) => m.organizationId)
          .filter((id): id is string => typeof id === 'string'),
      ),
    );
    if (orgIds.length === 0) return [];
    return this.orgReadRepo.find({ where: { organizationId: In(orgIds) } });
  }

  async get(organizationId: string): Promise<Organization> {
    const row = await this.orgReadRepo.findOne({ where: { organizationId } });
    if (!row)
      throw new NotFoundException(`Organization not found: ${organizationId}`);
    return row;
  }

  async create(dto: CreateOrganizationDTO): Promise<Organization> {
    const slug = dto.slug ?? deriveSlug(dto.name);
    const collision = await this.orgReadRepo.findOne({ where: { slug } });
    if (collision)
      throw new ConflictException(`Organization slug already taken: ${slug}`);
    return this.orgRepo.save(
      this.orgRepo.create({ name: dto.name, slug, isActive: true }),
    );
  }

  async update(
    organizationId: string,
    dto: UpdateOrganizationDTO,
  ): Promise<Organization> {
    await this.get(organizationId);
    if (dto.slug) {
      const collision = await this.orgReadRepo.findOne({
        where: { slug: dto.slug },
      });
      if (collision && collision.organizationId !== organizationId) {
        throw new ConflictException(
          `Organization slug already taken: ${dto.slug}`,
        );
      }
    }
    const patch: { name?: string; slug?: string; isActive?: boolean } = {};
    if (dto.name !== undefined) patch.name = dto.name;
    if (dto.slug !== undefined) patch.slug = dto.slug;
    if (dto.isActive !== undefined) patch.isActive = dto.isActive;
    await this.orgRepo.update({ organizationId }, patch);
    return this.get(organizationId);
  }

  async softDelete(organizationId: string): Promise<void> {
    await this.get(organizationId);
    await this.orgRepo.softDelete({ organizationId });
  }
}
