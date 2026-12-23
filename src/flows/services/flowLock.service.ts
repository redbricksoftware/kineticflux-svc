import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Flow, PermissionENUM, RoleMembership } from '@kineticflux/shared-dto';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';

export interface LockResult {
  flowId: string;
  isLocked: boolean;
  lockedByUserId: string | null;
  lockedAt: Date | null;
}

@Injectable()
export class FlowLockService {
  constructor(
    @InjectRepository(Flow, 'read')
    private readonly flowRead: Repository<Flow>,
    private readonly dataSource: DataSource,
    private readonly events: KFEventEmitterV2,
  ) {}

  async lock(organizationId: string, flowId: string, actorUserId: string): Promise<LockResult> {
    return this.dataSource.transaction(async (em) => {
      const flow = await em.findOne(Flow, {
        where: { flowId, organizationId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!flow) throw new NotFoundException(`Flow ${flowId} not found`);

      if (flow.isLocked && flow.lockedByUserId !== actorUserId) {
        throw new ConflictException({
          code: 'FLOW_ALREADY_LOCKED',
          lockedByUserId: flow.lockedByUserId,
          lockedAt: flow.lockedAt,
        });
      }

      // Idempotent: already locked by this user — no-op.
      if (flow.isLocked && flow.lockedByUserId === actorUserId) {
        return toResult(flow);
      }

      flow.isLocked = true;
      flow.lockedByUserId = actorUserId;
      flow.lockedAt = new Date();
      await em.save(Flow, flow);

      await this.events.sendMessage('flow.locked', {
        flowId: flow.flowId,
        organizationId,
        actorUserId,
        lockedAt: flow.lockedAt,
      });

      return toResult(flow);
    });
  }

  async unlock(organizationId: string, flowId: string, actorUserId: string, force: boolean): Promise<LockResult> {
    return this.dataSource.transaction(async (em) => {
      const flow = await em.findOne(Flow, {
        where: { flowId, organizationId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!flow) throw new NotFoundException(`Flow ${flowId} not found`);

      // Idempotent: already unlocked.
      if (!flow.isLocked) {
        return toResult(flow);
      }

      if (flow.lockedByUserId !== actorUserId) {
        if (!force) {
          throw new ConflictException({
            code: 'FLOW_LOCKED_BY_OTHER',
            lockedByUserId: flow.lockedByUserId,
            lockedAt: flow.lockedAt,
          });
        }

        // Force-unlock requires MEMBERSHIP_MANAGE (proxy for org admin).
        const hasMembershipManage = await this.actorHasPermission(em, organizationId, actorUserId, PermissionENUM.MEMBERSHIP_MANAGE);
        if (!hasMembershipManage) {
          throw new ForbiddenException({
            code: 'FORCE_UNLOCK_REQUIRES_ADMIN',
            message: 'Force-unlock requires MEMBERSHIP_MANAGE permission (org admin or owner).',
          });
        }
      }

      const prevLockedBy = flow.lockedByUserId;
      flow.isLocked = false;
      flow.lockedByUserId = null;
      flow.lockedAt = null;
      await em.save(Flow, flow);

      await this.events.sendMessage('flow.unlocked', {
        flowId: flow.flowId,
        organizationId,
        actorUserId,
        previousLockedByUserId: prevLockedBy,
        force,
      });

      return toResult(flow);
    });
  }

  /**
   * Checks if the actor has a specific permission by examining their
   * RoleMembership rows and the permissions granted to those roles.
   * Uses a direct DB join rather than importing auth infrastructure.
   * On the connection of the transaction that waits for it: another one could
   * keep it waiting for ever (svc-101-03), and a replica does not know yet who
   * has just lost the right.
   */
  private async actorHasPermission(em: EntityManager, organizationId: string, userId: string, permission: PermissionENUM): Promise<boolean> {
    const rows = await em
      .createQueryBuilder(RoleMembership, 'rm')
      .innerJoin('rm.role', 'r')
      .innerJoin('r.rolePermissions', 'rp')
      .innerJoin('rp.permission', 'p')
      .where('rm."userId" = :userId', { userId })
      // Removing a member or revoking a platform role keeps the row, inactive.
      .andWhere('rm."isActive" = true')
      .andWhere('(rm."organizationId" = :orgId OR rm."organizationId" IS NULL)', { orgId: organizationId })
      .andWhere('p."permissionENUM" = :perm', { perm: permission })
      .getCount();

    return rows > 0;
  }
}

function toResult(flow: Flow): LockResult {
  return {
    flowId: flow.flowId,
    isLocked: flow.isLocked,
    lockedByUserId: flow.lockedByUserId ?? null,
    lockedAt: flow.lockedAt ?? null,
  };
}
