import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Flow, RoleMembership, type StandardFields } from '@kineticflux/shared-dto';
import { DataSource, EntityManager, type Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { FlowLockService } from './flowLock.service.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const FLOW_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const ACTOR = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const OTHER_USER = 'dddddddd-dddd-dddd-dddd-dddddddddddd';

function buildFlow(overrides: Partial<Flow> = {}): Flow {
  return {
    flowId: FLOW_ID,
    organizationId: ORG,
    name: 'Test Flow',
    isActive: true,
    isLocked: false,
    lockedByUserId: null,
    lockedAt: null,
    publishedVersionId: null,
    draftVersionId: null,
    description: null,
    icon: null,
    gradient: null,
    basedOnTemplateId: null,
    standardFields: {} as unknown as StandardFields,
    ...overrides,
  } as unknown as Flow;
}

function buildSut(flowFindResult: Flow | null, hasMembershipManage = false) {
  const savedFlow = flowFindResult ? { ...flowFindResult } : null;

  const em: Partial<EntityManager> = {
    findOne: jest.fn().mockResolvedValue(savedFlow),
    save: jest.fn().mockImplementation((_cls, entity) => Promise.resolve(entity)),
  };

  const dataSource = {
    transaction: jest.fn().mockImplementation((fn: (em: EntityManager) => Promise<unknown>) => fn(em as EntityManager)),
  } as unknown as DataSource;

  const membershipQb = {
    innerJoin: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    getCount: jest.fn().mockResolvedValue(hasMembershipManage ? 1 : 0),
  };

  const membershipRead = {
    createQueryBuilder: jest.fn().mockReturnValue(membershipQb),
  };

  const flowRead = {
    findOne: jest.fn().mockResolvedValue(savedFlow),
  };

  const events: Partial<KFEventEmitterV2> = {
    sendMessage: jest.fn().mockResolvedValue(undefined),
  };

  const sut = new FlowLockService(flowRead as unknown as Repository<Flow>, membershipRead as unknown as Repository<RoleMembership>, dataSource, events as KFEventEmitterV2);

  return { sut, em, events, membershipQb };
}

describe('FlowLockService.lock', () => {
  it('locks a clean flow and emits flow.locked', async () => {
    const flow = buildFlow({ isLocked: false });
    const { sut, em, events } = buildSut(flow);

    const result = await sut.lock(ORG, FLOW_ID, ACTOR);

    expect(em.save).toHaveBeenCalledWith(
      Flow,
      expect.objectContaining({
        isLocked: true,
        lockedByUserId: ACTOR,
      }),
    );
    expect(events.sendMessage).toHaveBeenCalledWith(
      'flow.locked',
      expect.objectContaining({
        flowId: FLOW_ID,
        actorUserId: ACTOR,
      }),
    );
    expect(result.isLocked).toBe(true);
    expect(result.lockedByUserId).toBe(ACTOR);
  });

  it('is idempotent: locking by same user again does not throw or re-emit', async () => {
    const flow = buildFlow({ isLocked: true, lockedByUserId: ACTOR, lockedAt: new Date() });
    const { sut, events } = buildSut(flow);

    const result = await sut.lock(ORG, FLOW_ID, ACTOR);

    expect(result.isLocked).toBe(true);
    expect(events.sendMessage).not.toHaveBeenCalled();
  });

  it('throws 409 FLOW_ALREADY_LOCKED when locked by a different user', async () => {
    const flow = buildFlow({ isLocked: true, lockedByUserId: OTHER_USER, lockedAt: new Date() });
    const { sut } = buildSut(flow);

    await expect(sut.lock(ORG, FLOW_ID, ACTOR)).rejects.toMatchObject(expect.objectContaining({ status: 409 }));
  });

  it('throws NotFoundException when flow does not exist', async () => {
    const { sut } = buildSut(null);

    await expect(sut.lock(ORG, FLOW_ID, ACTOR)).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('FlowLockService.unlock', () => {
  it('unlocks when caller is the lock holder', async () => {
    const flow = buildFlow({ isLocked: true, lockedByUserId: ACTOR, lockedAt: new Date() });
    const { sut, em, events } = buildSut(flow);

    const result = await sut.unlock(ORG, FLOW_ID, ACTOR, false);

    expect(em.save).toHaveBeenCalledWith(
      Flow,
      expect.objectContaining({
        isLocked: false,
        lockedByUserId: null,
        lockedAt: null,
      }),
    );
    expect(events.sendMessage).toHaveBeenCalledWith(
      'flow.unlocked',
      expect.objectContaining({
        actorUserId: ACTOR,
        force: false,
      }),
    );
    expect(result.isLocked).toBe(false);
  });

  it('is idempotent: unlock on already-unlocked flow is a no-op', async () => {
    const flow = buildFlow({ isLocked: false });
    const { sut, events } = buildSut(flow);

    const result = await sut.unlock(ORG, FLOW_ID, ACTOR, false);

    expect(result.isLocked).toBe(false);
    expect(events.sendMessage).not.toHaveBeenCalled();
  });

  it('throws 409 FLOW_LOCKED_BY_OTHER when non-holder tries to unlock without force', async () => {
    const flow = buildFlow({ isLocked: true, lockedByUserId: OTHER_USER, lockedAt: new Date() });
    const { sut } = buildSut(flow);

    await expect(sut.unlock(ORG, FLOW_ID, ACTOR, false)).rejects.toMatchObject(expect.objectContaining({ status: 409 }));
  });

  it('force-unlock by admin succeeds and emits force=true', async () => {
    const flow = buildFlow({ isLocked: true, lockedByUserId: OTHER_USER, lockedAt: new Date() });
    const { sut, em, events } = buildSut(flow, /* hasMembershipManage */ true);

    const result = await sut.unlock(ORG, FLOW_ID, ACTOR, true);

    expect(em.save).toHaveBeenCalledWith(Flow, expect.objectContaining({ isLocked: false }));
    expect(events.sendMessage).toHaveBeenCalledWith('flow.unlocked', expect.objectContaining({ force: true }));
    expect(result.isLocked).toBe(false);
  });

  it('force-unlock by non-admin throws 403 FORCE_UNLOCK_REQUIRES_ADMIN', async () => {
    const flow = buildFlow({ isLocked: true, lockedByUserId: OTHER_USER, lockedAt: new Date() });
    const { sut } = buildSut(flow, /* hasMembershipManage */ false);

    await expect(sut.unlock(ORG, FLOW_ID, ACTOR, true)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('throws NotFoundException when flow does not exist', async () => {
    const { sut } = buildSut(null);

    await expect(sut.unlock(ORG, FLOW_ID, ACTOR, false)).rejects.toBeInstanceOf(NotFoundException);
  });
});
