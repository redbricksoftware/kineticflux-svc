import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { Agent, AgentStatusENUM, Organization, RoleMembership, User } from '@kineticflux/shared-dto';
import { OAuthClientKindENUM } from '@kineticflux/shared-dto/enums/oauthClient.enum';
import { OAuthClient } from '@kineticflux/shared-dto/oauth/oauthClient.entity';
import { DataSource, In, IsNull, MoreThan } from 'typeorm';
import { auditActorFields, type AuditActor } from '../../auth/helpers/auditActor.js';
import { closeAccount } from '../../auth/helpers/closePlatformAccount.js';
import { keepAnAdministrator, withoutAdministration } from '../../auth/helpers/keepAnAdministrator.js';
import { nameInMail } from '../../mail/safe-mail-text.helper.js';
import { MailService } from '../../mail/mail.service.js';
import { PlatformAuditLogService } from '../../platform/services/platformAuditLog.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { type ClosedAdministratorDTO, type CloseAdministratorDTO, type MachineAccessDTO, MachineAccessKindENUM } from '../dto/closeAdministrator.dto.js';
import { type FirstOwner, FirstOwnerService } from './firstOwner.service.js';

const MAILS_AT_ONCE = 10;

/**
 * Closes the account of somebody who is the last administrator or owner of an
 * organization, and names a new owner for it (ruling D43, svc-907-01): for a person
 * who is lost or not to be trusted any more, whom nobody else could remove.
 *
 * All in one transaction, so that no organization is ever without an administrator.
 * Staff can name an owner in this way only where this account was the last one; the
 * person may not be platform staff (FirstOwnerService). The membership ends too, so
 * that reopening the account does not bring the old administrator back.
 */
@Injectable()
export class CloseAdministratorService {
  private readonly logger = new Logger(CloseAdministratorService.name);

  constructor(
    @InjectDataSource()
    private readonly dataSource: DataSource,
    private readonly firstOwner: FirstOwnerService,
    private readonly platformAuditLog: PlatformAuditLogService,
    private readonly events: KFEventEmitterV2,
    private readonly mailer: MailService,
  ) {}

  async close(userId: string, dto: CloseAdministratorDTO, actor: AuditActor): Promise<ClosedAdministratorDTO> {
    const newOwners = new Map(dto.newOwners.map((o) => [o.organizationId, o.email]));
    if (newOwners.size !== dto.newOwners.length) throw new ConflictException({ code: 'TWO_NEW_OWNERS', message: 'Name one new owner for each organization.' });

    const ended: RoleMembership[] = [];
    const named = new Map<string, FirstOwner>();
    let administeredIds: string[] = [];
    await this.dataSource.transaction(async (em) => {
      if (!(await em.existsBy(User, { userId }))) throw new NotFoundException(`User not found: ${userId}`);
      // All people before the organizations, in the order of their ids, as keepAnAdministrator needs it.
      await em.query(`SELECT 1 FROM "users" WHERE "userId" = $1 OR LOWER("emailOrUserName") = ANY($2) ORDER BY "userId" FOR UPDATE`, [userId, [...newOwners.values()].map((e) => e.toLowerCase())]);
      await keepAnAdministrator(em, userId, null, async (administered) => {
        administeredIds = administered.map((o) => o.organizationId);
        await closeAccount(em, userId, actor);
        const lost = new Set((await withoutAdministration(em, administered)).map((o) => o.organizationId));
        const others = [...newOwners.keys()].filter((id) => !lost.has(id));
        if (others.length > 0) {
          throw new ConflictException({ code: 'ADMINISTRATOR_NOT_LOST', message: 'This account is not the last administrator or owner of an organization that a new owner was named for.', organizationIds: others });
        }
        for (const [organizationId, email] of newOwners) {
          const membership = await em.findOneByOrFail(RoleMembership, { organizationId, userId, isActive: true });
          await em.update(RoleMembership, { roleMembershipId: membership.roleMembershipId, organizationId }, { isActive: false, deactivatedAt: new Date() });
          ended.push(membership);
          const owner = await this.firstOwner.appoint(em, organizationId, email, actor);
          named.set(organizationId, owner);
          await this.platformAuditLog.auditPlatformAction(
            {
              actorUserId: actor.userId,
              actorRole: actor.role ?? 'SUPER_ADMIN', // what the route requires
              action: 'organization.administrator.replaced',
              targetOrgId: organizationId,
              targetResourceType: 'user',
              targetResourceId: userId,
              metadata: { closedUserId: userId, newOwnerUserId: owner.membership.userId, reason: dto.reason },
            },
            em,
          );
        }
      });
    });

    this.events.emit('user.updated', { userId, isAccountActive: false, ...auditActorFields(actor) });
    for (const { roleMembershipId, organizationId, roleId } of ended) await this.events.sendMessage('membership.deleted', { roleMembershipId, userId, organizationId, roleId, actorUserId: actor.userId });
    for (const owner of named.values()) await this.firstOwner.announce(owner, actor);
    const machineAccess = await this.machineAccess(userId, administeredIds);
    return { userId, ...(await this.tellMembers(userId, named, machineAccess)), machineAccess, administersAgainIfReopened: administeredIds.filter((id) => !newOwners.has(id)) };
  }

  /**
   * What signs in with a secret of its own goes on without the account (svc-992-02): only
   * its organization can tell what depends on it, so it is listed and not ended. Who made
   * an agent is not stored, but an organization has one, and whoever administers it can
   * give it a new token.
   */
  private async machineAccess(userId: string, organizationIds: string[]): Promise<MachineAccessDTO[]> {
    const now = new Date();
    const clients = await this.dataSource.getRepository(OAuthClient).find({ where: { createdBy: userId, kind: OAuthClientKindENUM.CONFIDENTIAL, disabledAt: IsNull() }, order: { createdAt: 'ASC' } });
    const agents = await this.dataSource.getRepository(Agent).find({
      where: [
        { organizationId: In(organizationIds), status: AgentStatusENUM.ACTIVE },
        { organizationId: In(organizationIds), status: AgentStatusENUM.PENDING_REGISTRATION, registrationTokenExpiresAt: MoreThan(now) },
      ],
    });
    return [
      ...clients.filter((c) => c.organizationId && (!c.clientSecretExpiresAt || c.clientSecretExpiresAt > now)).map((c) => ({ organizationId: c.organizationId!, kind: MachineAccessKindENUM.MCP_CLIENT, id: c.clientId, name: c.clientName })),
      ...agents.map((a) => ({ organizationId: a.organizationId, kind: MachineAccessKindENUM.AGENT, id: a.agentId, name: a.name })),
    ];
  }

  /** After the commit. A mail that fails is counted, so that staff can tell the person another way. */
  private async tellMembers(closedUserId: string, named: ReadonlyMap<string, FirstOwner>, machineAccess: MachineAccessDTO[]): Promise<{ told: number; notTold: number }> {
    const count = { told: 0, notTold: 0 };
    const closed = await this.dataSource.getRepository(User).findOneByOrFail({ userId: closedUserId });
    for (const [organizationId, { membership }] of named) {
      const organization = await this.dataSource.getRepository(Organization).findOneByOrFail({ organizationId });
      const members = await this.dataSource.getRepository(RoleMembership).find({ where: { organizationId, isActive: true, user: { isAccountActive: true } }, relations: { user: true } });
      const owner = members.find((m) => m.userId === membership.userId)?.user;
      const organizationName = nameInMail(organization.name);
      const nameOf = (user?: User): string => `${nameInMail(user?.name ?? '')} (${nameInMail(user?.emailOrUserName ?? '', 254)})`;
      const subject = `${organizationName} has a new owner on Kinetic Flux`;
      const body =
        `Kinetic Flux staff closed the account of ${nameOf(closed)}, who administered ${organizationName}, and made ${nameOf(owner)} an owner of the organization.\n\n` +
        `You get this mail because you are a member. If you did not expect this change, ask the new owner or Kinetic Flux support.`;
      const left = machineAccess.filter((a) => a.organizationId === organizationId).map((a) => `- ${a.kind === MachineAccessKindENUM.AGENT ? 'Agent' : 'MCP client'} ${nameInMail(a.name)} (${a.id})`);
      const forOwner = left.length === 0 ? body : `${body}\n\nThese sign in with a secret of their own and go on working. The closed account may know it: check each of them, and revoke or renew what you do not trust.\n${left.join('\n')}`;
      const people = [...new Set(members.map((m) => m.user.emailOrUserName))];
      for (let i = 0; i < people.length; i += MAILS_AT_ONCE) {
        const sent = await Promise.allSettled(people.slice(i, i + MAILS_AT_ONCE).map((to) => this.mailer.send({ to, subject, body: to === owner?.emailOrUserName ? forOwner : body })));
        for (const s of sent) {
          if (s.status === 'fulfilled') count.told++;
          else {
            count.notTold++;
            this.logger.warn(`a member was not told of the new owner: organizationId=${organizationId}: ${s.reason instanceof Error ? s.reason.message : 'unknown error'}`);
          }
        }
      }
    }
    return count;
  }
}
