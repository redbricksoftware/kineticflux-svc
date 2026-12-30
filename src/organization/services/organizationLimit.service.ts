import { ConflictException, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Organization } from '@kineticflux/shared-dto';
import type { EntityManager, Repository } from 'typeorm';
import { requireBoolEnv } from '../../shared/config/requireBoolEnv.js';
import type { OrganizationCreationDTO } from '../dto/organizationCreation.dto.js';

export const ALLOW_MULTIPLE_ORGANIZATIONS_ENV = 'ALLOW_MULTIPLE_ORGANIZATIONS';

/**
 * One organization per installation, unless ALLOW_MULTIPLE_ORGANIZATIONS is on.
 *
 * Every organization that is not deleted counts, a suspended one too. Otherwise suspending
 * one, creating another and lifting the suspension would give two. Because of that, lifting
 * a suspension never adds an organization and needs no check, and an installation that
 * already has several can go on using, suspending and reactivating all of them.
 *
 * Whatever else brings an organization to life, such as restoring a deleted one, has to
 * call `assertRoomForOne` in its transaction.
 */
@Injectable()
export class OrganizationLimitService implements OnApplicationBootstrap {
  private readonly logger = new Logger(OrganizationLimitService.name);
  private readonly multipleAllowed = requireBoolEnv(ALLOW_MULTIPLE_ORGANIZATIONS_ENV, process.env[ALLOW_MULTIPLE_ORGANIZATIONS_ENV], false);

  constructor(@InjectRepository(Organization, 'read') private readonly orgReadRepo: Repository<Organization>) {}

  async onApplicationBootstrap(): Promise<void> {
    if (this.multipleAllowed) return;
    try {
      const count = await this.orgReadRepo.count();
      if (count > 1) {
        this.logger.warn(
          `This installation has ${count} organizations, but this release supports one: organizations are not yet protected from each other's memory use. All of them keep working, but no more can be created while ${ALLOW_MULTIPLE_ORGANIZATIONS_ENV} is off.`,
        );
      }
    } catch (err) {
      // Only the warning depends on this, so svc starts all the same.
      this.logger.error('Could not count the organizations', { err });
    }
  }

  /** Call it before the organization is written, in the same transaction: a second request waits here until the first has committed or rolled back. */
  async assertRoomForOne(em: EntityManager): Promise<void> {
    if (this.multipleAllowed) return;
    // A statement of its own, so that the next one sees what the request before has committed.
    await em.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, ['single-organization']);
    if (await em.exists(Organization)) {
      throw new ConflictException({
        code: 'SINGLE_ORGANIZATION_ONLY',
        message: `This installation already has an organization, and this release supports only one. Use the existing organization, or delete it before you create another. A suspended organization counts too. For development, whoever runs the server can allow several with ${ALLOW_MULTIPLE_ORGANIZATIONS_ENV}=true.`,
      });
    }
  }

  /** For clients, so that they do not offer what would be refused. */
  async creation(): Promise<OrganizationCreationDTO> {
    return { multipleAllowed: this.multipleAllowed, available: this.multipleAllowed || !(await this.orgReadRepo.exists()) };
  }
}
