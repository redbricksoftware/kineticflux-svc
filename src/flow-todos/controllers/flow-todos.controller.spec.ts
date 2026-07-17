import { jest } from '@jest/globals';
import { FlowTodoKindENUM } from '@kineticflux/shared-dto';
import { FlowTodosController } from './flow-todos.controller.js';

const ORG = '11111111-1111-1111-1111-111111111111';
const FLOW = '22222222-2222-2222-2222-222222222222';
const ITEM = '44444444-4444-4444-4444-444444444444';
const user = { sub: '33333333-3333-3333-3333-333333333333' };

describe('FlowTodosController', () => {
  const svc = {
    list: jest.fn(() => []),
    create: jest.fn(() => ({})),
    update: jest.fn(() => ({})),
    remove: jest.fn(() => undefined),
  };
  const ctrl = new FlowTodosController(svc as never);

  it('maps params into service args on each route', async () => {
    await ctrl.list(ORG, FLOW);
    expect(svc.list).toHaveBeenCalledWith({ organizationId: ORG, flowId: FLOW });

    const body = { text: 'x', kind: FlowTodoKindENUM.TODO };
    await ctrl.create(ORG, FLOW, body, user as never);
    expect(svc.create).toHaveBeenCalledWith({ organizationId: ORG, flowId: FLOW, actorUserId: user.sub, body });

    await ctrl.update(ORG, FLOW, ITEM, { completed: true }, user as never);
    expect(svc.update).toHaveBeenCalledWith({ organizationId: ORG, flowId: FLOW, flowTodoItemId: ITEM, actorUserId: user.sub, body: { completed: true } });

    await ctrl.remove(ORG, FLOW, ITEM, user as never);
    expect(svc.remove).toHaveBeenCalledWith({ organizationId: ORG, flowId: FLOW, flowTodoItemId: ITEM, actorUserId: user.sub });
  });
});
