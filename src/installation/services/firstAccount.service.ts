import { ConflictException, ForbiddenException, Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { Role, RoleENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import * as bcrypt from 'bcrypt';
import { createHash, timingSafeEqual } from 'node:crypto';
import { DataSource, type EntityManager } from 'typeorm';
import { AuthService, type BuiltSession, WEB_BASE_URL_INJECT } from '../../auth/services/auth.service.js';
import { assertPasswordStrength } from '../../auth/utils/passwordStrength.util.js';
import { ALLOW_MULTIPLE_ORGANIZATIONS_ENV } from '../../organization/services/organizationLimit.service.js';
import { OrganizationService } from '../../organization/services/organization.service.js';
import { PlatformAuditLogService } from '../../platform/services/platformAuditLog.service.js';
import { requireBoolEnv } from '../../shared/config/requireBoolEnv.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { CreateFirstAccountDTO } from '../dto/installation.dto.js';

export const FIRST_ACCOUNT_CODE_ENV = 'FIRST_ACCOUNT_CODE';
const MIN_CODE_LENGTH = 20;
const PASSWORD_BCRYPT_ROUNDS = 12;

function codeFromEnv(): string | null {
  const code = process.env[FIRST_ACCOUNT_CODE_ENV]?.trim();
  if (!code) return null;
  if (code.length < MIN_CODE_LENGTH) throw new Error(`FATAL: ${FIRST_ACCOUNT_CODE_ENV} must have at least ${MIN_CODE_LENGTH} characters, chosen at random.`);
  // Where several organizations share an installation, its staff own none of them.
  if (requireBoolEnv(ALLOW_MULTIPLE_ORGANIZATIONS_ENV, process.env[ALLOW_MULTIPLE_ORGANIZATIONS_ENV], false)) {
    throw new Error(`FATAL: ${FIRST_ACCOUNT_CODE_ENV} is for an installation with one organization. Remove it, or turn ${ALLOW_MULTIPLE_ORGANIZATIONS_ENV} off.`);
  }
  return code;
}

const digest = (text: string): Buffer => createHash('sha256').update(text).digest();

/**
 * The first account of an installation that one company runs for itself, made in the browser. It works once,
 * on a database without any account, and only with the code that svc writes to its log: whoever can read that
 * runs the server, and anybody else who reaches the page first can do nothing there.
 *
 * This account runs the installation and owns its organization, both. Elsewhere platform staff may not own an
 * organization (SVC-SEC-002), because its owner controls the vault keys. That protects customers from whoever
 * runs the servers, and here these are the same people.
 */
@Injectable()
export class FirstAccountService implements OnApplicationBootstrap {
  private readonly logger = new Logger(FirstAccountService.name);
  private readonly code = codeFromEnv();

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly organizations: OrganizationService,
    private readonly auth: AuthService,
    private readonly audit: PlatformAuditLogService,
    private readonly events: KFEventEmitterV2,
    @Inject(WEB_BASE_URL_INJECT) private readonly webBaseUrl: string,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (await this.isNeeded()) this.logger.log(`There is no account yet. Make the first one here: ${this.webBaseUrl.replace(/\/+$/, '')}/setup#code=${this.code}`);
  }

  async isNeeded(): Promise<boolean> {
    return this.code !== null && !(await this.dataSource.manager.exists(User));
  }

  async create(dto: CreateFirstAccountDTO, replacedToken?: string | null): Promise<BuiltSession> {
    if (this.code === null || !timingSafeEqual(digest(dto.code.trim()), digest(this.code))) {
      throw new ForbiddenException({ code: 'FIRST_ACCOUNT_CODE_WRONG', message: 'This code is not right. Open the link from the log of svc again.' });
    }
    const email = dto.email.trim().toLowerCase();
    const name = dto.name.trim() || email;
    assertPasswordStrength(dto.password, [email, name]);
    const hashedPassword = await bcrypt.hash(dto.password, PASSWORD_BCRYPT_ROUNDS);

    const { user, organization } = await this.dataSource.transaction(async (em) => {
      await this.assertFirst(em);
      const user = await em.save(User, em.create(User, { emailOrUserName: email, name, hashedPassword, userVerified: true, isAccountActive: true, mustChangePassword: false, tokenVersion: 0 }));
      const organization = await this.organizations.createFor(em, dto.organizationName.trim() || name, user.userId);
      const staff = await em.findOneByOrFail(Role, { roleENUM: RoleENUM.SUPER_ADMIN });
      await em.save(RoleMembership, em.create(RoleMembership, { userId: user.userId, roleId: staff.roleId, organizationId: null, isActive: true }));
      await this.audit.auditPlatformAction({ actorUserId: user.userId, actorRole: 'SUPER_ADMIN', action: 'installation.first_account.created', targetOrgId: organization.organizationId, targetResourceType: 'user', targetResourceId: user.userId }, em);
      return { user, organization };
    });

    this.events.emit('user.created', { userId: user.userId, emailOrUserName: email, mustChangePassword: false, actorUserId: user.userId, actorRole: 'SUPER_ADMIN' });
    this.organizations.announceCreated(organization, { userId: user.userId, role: 'SUPER_ADMIN' });
    return this.auth.openSessionForUser(user.userId, replacedToken);
  }

  /** A second request waits here until the first has committed, and then finds its account. */
  private async assertFirst(em: EntityManager): Promise<void> {
    await em.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, ['first-account']);
    if (await em.exists(User)) throw new ConflictException({ code: 'FIRST_ACCOUNT_EXISTS', message: 'This installation already has an account. Sign in, or ask its owner for an invitation.' });
  }
}
