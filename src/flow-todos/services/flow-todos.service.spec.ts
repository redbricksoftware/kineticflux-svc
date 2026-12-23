import { jest } from '@jest/globals';
import { NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { FlowTodoItem, FlowTodoKindENUM } from '@kineticflux/shared-dto';
import { FlowTodosService, MAX_ITEMS_PER_FLOW } from './flow-todos.service.js';
import { sortFlowTodoItems } from './sort-flow-todo-items.js';

const ORG = '11111111-1111-1111-1111-111111111111';
const FLOW = '22222222-2222-2222-2222-222222222222';
const ACTOR = '33333333-3333-3333-3333-333333333333';

function makeItem(over: Partial<FlowTodoItem> = {}): FlowTodoItem {
  return {
    flowTodoItemId: '44444444-4444-4444-4444-444444444444',
    organizationId: ORG,
    flowId: FLOW,
    text: 'wire the trigger',
    kind: FlowTodoKindENUM.TODO,
    sortOrder: 1000,
    completedAt: null,
    completedByUserId: null,
    createdByUserId: ACTOR,
    createdAt: new Date('2026-07-16T10:00:00Z'),
    updatedAt: new Date('2026-07-16T10:00:00Z'),
    ...over,
  } as FlowTodoItem;
}

function makeService() {
  const qb = {
    select: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    getRawOne: jest.fn(() => Promise.resolve({ max: null as number | null })),
  };
  const writeRepo = {
    count: jest.fn(() => Promise.resolve(0)),
    findOne: jest.fn(() => Promise.resolve(null as FlowTodoItem | null)),
    create: jest.fn((x: Partial<FlowTodoItem>) => x as FlowTodoItem),
    save: jest.fn((x: FlowTodoItem) => Promise.resolve({ ...makeItem(), ...x })),
    delete: jest.fn(() => Promise.resolve({ affected: 1 })),
    createQueryBuilder: jest.fn(() => qb),
  };
  const memberships = { find: jest.fn(() => Promise.resolve([{ userId: ACTOR, user: { name: 'Bryce', emailOrUserName: 'b@example.com' } }])) };
  const readRepo = { find: jest.fn(() => Promise.resolve([] as FlowTodoItem[])), manager: memberships };
  const flowReadRepo = { findOne: jest.fn(() => Promise.resolve({ flowId: FLOW, organizationId: ORG })) };
  const events = { emit: jest.fn() };
  const svc = new FlowTodosService(writeRepo as never, readRepo as never, flowReadRepo as never, events as never);
  return { svc, writeRepo, readRepo, flowReadRepo, events, qb };
}

describe('sortFlowTodoItems', () => {
  it('puts open items first by sortOrder, completed last by most-recent completion', () => {
    const a = makeItem({ flowTodoItemId: 'a'.repeat(36), sortOrder: 2000 });
    const b = makeItem({ flowTodoItemId: 'b'.repeat(36), sortOrder: 1000 });
    const c = makeItem({ flowTodoItemId: 'c'.repeat(36), completedAt: new Date('2026-07-15T00:00:00Z') });
    const d = makeItem({ flowTodoItemId: 'd'.repeat(36), completedAt: new Date('2026-07-16T00:00:00Z') });
    const out = sortFlowTodoItems([a, c, b, d]);
    expect(out.map((i) => i.flowTodoItemId)).toEqual([b.flowTodoItemId, a.flowTodoItemId, d.flowTodoItemId, c.flowTodoItemId]);
  });
});

describe('FlowTodosService', () => {
  it('list 404s when the flow is not in the org', async () => {
    const { svc, flowReadRepo } = makeService();
    (flowReadRepo.findOne as jest.Mock).mockResolvedValue(null as never);
    await expect(svc.list({ organizationId: ORG, flowId: FLOW })).rejects.toBeInstanceOf(NotFoundException);
    const flowLookup = (flowReadRepo.findOne as jest.Mock).mock.calls[0][0] as { where: { flowId: string; organizationId: string } };
    expect(flowLookup.where).toEqual(expect.objectContaining({ flowId: FLOW, organizationId: ORG }));
  });

  it('create appends at sortOrder 1000 on an empty flow', async () => {
    const { svc, writeRepo } = makeService();
    // qb.getRawOne defaults to { max: null } — no open items yet.
    await svc.create({ organizationId: ORG, flowId: FLOW, actorUserId: ACTOR, body: { text: 'first', kind: FlowTodoKindENUM.TODO } });
    const created = (writeRepo.create as jest.Mock).mock.calls[0][0] as Partial<FlowTodoItem>;
    expect(created.sortOrder).toBe(1000);
  });

  it('create appends after the max open sortOrder and emits created', async () => {
    const { svc, qb, events, writeRepo } = makeService();
    (qb.getRawOne as jest.Mock).mockResolvedValue({ max: 3000 } as never);
    await svc.create({ organizationId: ORG, flowId: FLOW, actorUserId: ACTOR, body: { text: '  new item ', kind: FlowTodoKindENUM.IDEA } });
    const created = (writeRepo.create as jest.Mock).mock.calls[0][0] as Partial<FlowTodoItem>;
    expect(created.sortOrder).toBe(4000);
    expect(created.text).toBe('new item');
    expect(events.emit).toHaveBeenCalledWith('flow_todo_item.created', expect.objectContaining({ organizationId: ORG, flowId: FLOW, actorUserId: ACTOR }));
  });

  it('create 422s at the item cap', async () => {
    const { svc, writeRepo } = makeService();
    (writeRepo.count as jest.Mock).mockResolvedValue(MAX_ITEMS_PER_FLOW as never);
    await expect(svc.create({ organizationId: ORG, flowId: FLOW, actorUserId: ACTOR, body: { text: 'x', kind: FlowTodoKindENUM.TODO } })).rejects.toBeInstanceOf(UnprocessableEntityException);
  });

  it('update completed:true stamps completedAt + completedByUserId and emits completed', async () => {
    const { svc, writeRepo, events } = makeService();
    (writeRepo.findOne as jest.Mock).mockResolvedValue(makeItem() as never);
    await svc.update({ organizationId: ORG, flowId: FLOW, flowTodoItemId: makeItem().flowTodoItemId, actorUserId: ACTOR, body: { completed: true } });
    const itemLookup = (writeRepo.findOne as jest.Mock).mock.calls[0][0] as {
      where: { flowTodoItemId: string; organizationId: string; flowId: string };
    };
    expect(itemLookup.where).toEqual(expect.objectContaining({ flowTodoItemId: makeItem().flowTodoItemId, organizationId: ORG, flowId: FLOW }));
    const saved = (writeRepo.save as jest.Mock).mock.calls[0][0] as FlowTodoItem;
    expect(saved.completedAt).toBeInstanceOf(Date);
    expect(saved.completedByUserId).toBe(ACTOR);
    expect(events.emit).toHaveBeenCalledWith('flow_todo_item.completed', expect.anything());
  });

  it('update completed:false clears completion and re-appends to the open list', async () => {
    const { svc, writeRepo, qb, events } = makeService();
    (writeRepo.findOne as jest.Mock).mockResolvedValue(makeItem({ completedAt: new Date(), completedByUserId: ACTOR }) as never);
    (qb.getRawOne as jest.Mock).mockResolvedValue({ max: 5000 } as never);
    await svc.update({ organizationId: ORG, flowId: FLOW, flowTodoItemId: makeItem().flowTodoItemId, actorUserId: ACTOR, body: { completed: false } });
    const saved = (writeRepo.save as jest.Mock).mock.calls[0][0] as FlowTodoItem;
    expect(saved.completedAt).toBeNull();
    expect(saved.completedByUserId).toBeNull();
    expect(saved.sortOrder).toBe(6000);
    expect(events.emit).toHaveBeenCalledWith('flow_todo_item.uncompleted', expect.anything());
  });

  it('update 404s when the item is not in the org+flow scope', async () => {
    const { svc } = makeService();
    await expect(svc.update({ organizationId: ORG, flowId: FLOW, flowTodoItemId: makeItem().flowTodoItemId, actorUserId: ACTOR, body: { text: 'x' } })).rejects.toBeInstanceOf(NotFoundException);
  });

  it('remove deletes org-scoped and emits deleted', async () => {
    const { svc, writeRepo, events } = makeService();
    (writeRepo.findOne as jest.Mock).mockResolvedValue(makeItem() as never);
    await svc.remove({ organizationId: ORG, flowId: FLOW, flowTodoItemId: makeItem().flowTodoItemId, actorUserId: ACTOR });
    expect(writeRepo.delete).toHaveBeenCalledWith({ flowTodoItemId: makeItem().flowTodoItemId, organizationId: ORG, flowId: FLOW });
    expect(events.emit).toHaveBeenCalledWith('flow_todo_item.deleted', expect.anything());
  });
});
