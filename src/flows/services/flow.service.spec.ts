import { NotFoundException, PayloadTooLargeException, UnprocessableEntityException } from '@nestjs/common';
import { CreateFlowDTO, Flow, UpdateFlowDTO } from '@kineticflux/shared-dto';
import { DataSource, EntityManager } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';
import { FlowGraphValidator } from './flowGraph.validator';
import { FlowService } from './flow.service';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ACTOR = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const FLOW_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const TEMPLATE_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';

function buildFlow(overrides: Partial<Flow> = {}): Flow {
  return {
    flowId: FLOW_ID,
    organizationId: ORG,
    name: 'Test Flow',
    description: null,
    icon: null,
    gradient: null,
    data: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
    isActive: true,
    basedOnTemplateId: null,
    standardFields: { createdDate: new Date('2024-01-01'), updatedDate: new Date('2024-01-02') } as any,
    ...overrides,
  } as Flow;
}

function makeDataSource(savedEntity: Flow): {
  dataSource: DataSource;
  em: EntityManager;
} {
  const em = {
    save: jest.fn().mockResolvedValue(savedEntity),
    findOne: jest.fn().mockResolvedValue(savedEntity),
    delete: jest.fn().mockResolvedValue(undefined),
    insert: jest.fn().mockResolvedValue(undefined),
  } as unknown as EntityManager;

  const dataSource = {
    transaction: jest.fn().mockImplementation((fn: (em: EntityManager) => Promise<unknown>) => fn(em)),
  } as unknown as DataSource;

  return { dataSource, em };
}

function build(savedEntity: Flow) {
  const { dataSource, em } = makeDataSource(savedEntity);
  const flowReadRepo = {
    findOne: jest.fn().mockResolvedValue(savedEntity),
  };
  const validator = {
    validate: jest.fn().mockResolvedValue([]),
  } as unknown as FlowGraphValidator;
  const events = {
    sendMessage: jest.fn().mockResolvedValue(undefined),
  } as unknown as KFEventEmitterV2;

  const sut = new FlowService(flowReadRepo as never, dataSource, validator, events);

  return { sut, dataSource, em, flowReadRepo, events, validator };
}

describe('FlowService.create', () => {
  it('persists basedOnTemplateId when supplied in DTO', async () => {
    const flow = buildFlow({ basedOnTemplateId: TEMPLATE_ID });
    const { sut, em } = build(flow);

    const dto: CreateFlowDTO = {
      name: 'Test Flow',
      basedOnTemplateId: TEMPLATE_ID,
    };

    const result = await sut.create(ORG, dto, ACTOR);

    expect(em.save).toHaveBeenCalledWith(Flow, expect.objectContaining({ basedOnTemplateId: TEMPLATE_ID }));
    expect(result.basedOnTemplateId).toBe(TEMPLATE_ID);
  });

  it('defaults basedOnTemplateId to null when omitted from DTO', async () => {
    const flow = buildFlow({ basedOnTemplateId: null });
    const { sut, em } = build(flow);

    const dto: CreateFlowDTO = { name: 'Test Flow' };

    const result = await sut.create(ORG, dto, ACTOR);

    expect(em.save).toHaveBeenCalledWith(Flow, expect.objectContaining({ basedOnTemplateId: null }));
    expect(result.basedOnTemplateId).toBeNull();
  });

  it('emits flow.created event with basedOnTemplateId in payload', async () => {
    const flow = buildFlow({ basedOnTemplateId: TEMPLATE_ID });
    const { sut, events } = build(flow);

    const dto: CreateFlowDTO = {
      name: 'Test Flow',
      basedOnTemplateId: TEMPLATE_ID,
    };

    await sut.create(ORG, dto, ACTOR);

    expect(events.sendMessage).toHaveBeenCalledWith('flow.created', {
      flowId: FLOW_ID,
      organizationId: ORG,
      basedOnTemplateId: TEMPLATE_ID,
      createdBy: ACTOR,
    });
  });

  it('emits flow.created with basedOnTemplateId null when not supplied', async () => {
    const flow = buildFlow({ basedOnTemplateId: null });
    const { sut, events } = build(flow);

    const dto: CreateFlowDTO = { name: 'Test Flow' };

    await sut.create(ORG, dto, ACTOR);

    expect(events.sendMessage).toHaveBeenCalledWith('flow.created', {
      flowId: FLOW_ID,
      organizationId: ORG,
      basedOnTemplateId: null,
      createdBy: ACTOR,
    });
  });

  it('uses default empty graph when data is omitted', async () => {
    const flow = buildFlow();
    const { sut, em } = build(flow);

    const dto: CreateFlowDTO = { name: 'Test Flow' };

    await sut.create(ORG, dto, ACTOR);

    expect(em.save).toHaveBeenCalledWith(
      Flow,
      expect.objectContaining({
        data: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
      }),
    );
  });

  it('create rejects invalid graph data via validator', async () => {
    const flow = buildFlow();
    const { sut, validator } = build(flow);

    (validator.validate as jest.Mock).mockResolvedValueOnce([{ path: 'nodes', message: 'bad' }]);

    await expect(
      sut.create(
        ORG,
        {
          name: 'x',
          data: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
        },
        ACTOR,
      ),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
  });

  it('create rejects graphs exceeding size limits', async () => {
    const flow = buildFlow();
    const { sut } = build(flow);

    jest.spyOn(sut as any, 'enforceSizeLimits').mockImplementationOnce(() => {
      throw new PayloadTooLargeException('too big');
    });

    await expect(
      sut.create(
        ORG,
        {
          name: 'x',
          data: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
        },
        ACTOR,
      ),
    ).rejects.toBeInstanceOf(PayloadTooLargeException);
  });

  it('persists description on create', async () => {
    const flow = buildFlow({ description: 'Hello' });
    const { sut, em } = build(flow);

    const dto: CreateFlowDTO = { name: 'With desc', description: 'Hello' };
    const result = await sut.create(ORG, dto, ACTOR);

    expect(em.save).toHaveBeenCalledWith(Flow, expect.objectContaining({ description: 'Hello' }));
    expect(result.description).toBe('Hello');
  });

  it('defaults description to null when omitted', async () => {
    const flow = buildFlow({ description: null });
    const { sut, em } = build(flow);

    const dto: CreateFlowDTO = { name: 'No desc' };
    const result = await sut.create(ORG, dto, ACTOR);

    expect(em.save).toHaveBeenCalledWith(Flow, expect.objectContaining({ description: null }));
    expect(result.description).toBeNull();
  });

  it('persists icon and gradient when supplied in DTO', async () => {
    const flow = buildFlow({ icon: 'Workflow', gradient: '5' } as Partial<Flow>);
    const { sut, em } = build(flow);

    const dto: CreateFlowDTO = {
      name: 'Test Flow',
      icon: 'Workflow',
      gradient: '5',
    };

    await sut.create(ORG, dto, ACTOR);

    expect(em.save).toHaveBeenCalledWith(
      Flow,
      expect.objectContaining({ icon: 'Workflow', gradient: '5' }),
    );
  });

  it('defaults icon and gradient to null when omitted from DTO', async () => {
    const flow = buildFlow();
    const { sut, em } = build(flow);

    const dto: CreateFlowDTO = { name: 'Test Flow' };

    await sut.create(ORG, dto, ACTOR);

    expect(em.save).toHaveBeenCalledWith(
      Flow,
      expect.objectContaining({ icon: null, gradient: null }),
    );
  });
});

describe('FlowService.update', () => {
  it('does NOT mutate basedOnTemplateId — field is absent from UpdateFlowDTO', async () => {
    const originalFlow = buildFlow({ basedOnTemplateId: TEMPLATE_ID });
    const { sut, em } = build(originalFlow);

    const patch: UpdateFlowDTO = { name: 'Renamed' };

    await sut.update(ORG, FLOW_ID, patch);

    // em.save is called with the flow object. basedOnTemplateId must remain unchanged.
    const savedArg = (em.save as jest.Mock).mock.calls[0][1] as Partial<Flow>;
    // The update path reads `patch.data` and `patch.name`/`patch.isActive` only.
    // It never touches basedOnTemplateId, so the field on the entity is untouched.
    expect(savedArg).not.toHaveProperty('basedOnTemplateId', 'anything-new');
    // Belt-and-suspenders: UpdateFlowDTO has no basedOnTemplateId key
    expect('basedOnTemplateId' in patch).toBe(false);
    // Explicit assertion: the saved entity preserves the original basedOnTemplateId
    expect(savedArg.basedOnTemplateId).toBe(TEMPLATE_ID);
  });

  it('emits flow.updated after a successful patch', async () => {
    const flow = buildFlow();
    const { sut, events } = build(flow);

    await sut.update(ORG, FLOW_ID, { name: 'New Name' });

    expect(events.sendMessage).toHaveBeenCalledWith('flow.updated', {
      flowId: FLOW_ID,
      organizationId: ORG,
    });
  });

  it('PATCH leaves description alone when omitted', async () => {
    const flow = buildFlow({ description: 'orig' });
    const { sut, em } = build(flow);

    await sut.update(ORG, FLOW_ID, { name: 'Y' });

    const savedArg = (em.save as jest.Mock).mock.calls[0][1] as Partial<Flow>;
    expect(savedArg.description).toBe('orig');
  });

  it('PATCH overwrites description when string', async () => {
    const flow = buildFlow({ description: 'orig' });
    const { sut, em } = build(flow);

    await sut.update(ORG, FLOW_ID, { description: 'new' });

    const savedArg = (em.save as jest.Mock).mock.calls[0][1] as Partial<Flow>;
    expect(savedArg.description).toBe('new');
  });

  it('PATCH clears description when null', async () => {
    const flow = buildFlow({ description: 'orig' });
    const { sut, em } = build(flow);

    await sut.update(ORG, FLOW_ID, { description: null });

    const savedArg = (em.save as jest.Mock).mock.calls[0][1] as Partial<Flow>;
    expect(savedArg.description).toBeNull();
  });

  it('throws NotFoundException when flow does not exist', async () => {
    const { em, dataSource } = makeDataSource(buildFlow());
    (em.findOne as jest.Mock).mockResolvedValue(null);
    const flowReadRepo = { findOne: jest.fn().mockResolvedValue(null) };
    const validator = {
      validate: jest.fn().mockResolvedValue([]),
    } as unknown as FlowGraphValidator;
    const events = { sendMessage: jest.fn() } as unknown as KFEventEmitterV2;

    const sut = new FlowService(flowReadRepo as never, dataSource, validator, events);

    await expect(sut.update(ORG, FLOW_ID, { name: 'x' })).rejects.toBeInstanceOf(NotFoundException);
  });

  it('mutates icon when provided', async () => {
    const flow = buildFlow({ icon: 'Mail' } as Partial<Flow>);
    const { sut, em } = build(flow);

    const dto: UpdateFlowDTO = { icon: 'Workflow' };
    await sut.update(ORG, FLOW_ID, dto);

    expect(em.save).toHaveBeenCalledWith(
      Flow,
      expect.objectContaining({ icon: 'Workflow' }),
    );
  });

  it('mutates gradient when provided', async () => {
    const flow = buildFlow({ gradient: '0' } as Partial<Flow>);
    const { sut, em } = build(flow);

    const dto: UpdateFlowDTO = { gradient: '7' };
    await sut.update(ORG, FLOW_ID, dto);

    expect(em.save).toHaveBeenCalledWith(
      Flow,
      expect.objectContaining({ gradient: '7' }),
    );
  });

  it('leaves icon untouched when omitted', async () => {
    const flow = buildFlow({ icon: 'Mail' } as Partial<Flow>);
    const { sut, em } = build(flow);

    await sut.update(ORG, FLOW_ID, { name: 'Renamed' });

    expect(em.save).toHaveBeenCalledWith(
      Flow,
      expect.objectContaining({ icon: 'Mail' }),
    );
  });
});

describe('FlowService.disable', () => {
  it('flips isActive to false and emits flow.disabled', async () => {
    const activeFlow = buildFlow({ isActive: true });
    const disabledFlow = buildFlow({ isActive: false });
    const { dataSource, em } = makeDataSource(activeFlow);
    // em.findOne returns active flow; em.save returns disabled flow
    (em.findOne as jest.Mock).mockResolvedValue(activeFlow);
    (em.save as jest.Mock).mockResolvedValue(disabledFlow);
    const flowReadRepo = { findOne: jest.fn().mockResolvedValue(activeFlow) };
    const validator = { validate: jest.fn().mockResolvedValue([]) } as unknown as FlowGraphValidator;
    const events = { sendMessage: jest.fn().mockResolvedValue(undefined) } as unknown as KFEventEmitterV2;
    const sut = new FlowService(flowReadRepo as never, dataSource, validator, events);

    const result = await sut.disable(ORG, FLOW_ID, ACTOR);

    expect(result.isActive).toBe(false);
    expect(events.sendMessage).toHaveBeenCalledWith(
      'flow.disabled',
      expect.objectContaining({
        flowId: FLOW_ID,
        organizationId: ORG,
        actorUserId: ACTOR,
      }),
    );
  });

  it('is idempotent: second call on already-disabled flow no-ops, no event re-emitted', async () => {
    const disabledFlow = buildFlow({ isActive: false });
    const { dataSource, em } = makeDataSource(disabledFlow);
    (em.findOne as jest.Mock).mockResolvedValue(disabledFlow);
    const flowReadRepo = { findOne: jest.fn().mockResolvedValue(disabledFlow) };
    const validator = { validate: jest.fn().mockResolvedValue([]) } as unknown as FlowGraphValidator;
    const events = { sendMessage: jest.fn().mockResolvedValue(undefined) } as unknown as KFEventEmitterV2;
    const sut = new FlowService(flowReadRepo as never, dataSource, validator, events);

    const result = await sut.disable(ORG, FLOW_ID, ACTOR);

    expect(result.isActive).toBe(false);
    expect(events.sendMessage).not.toHaveBeenCalledWith('flow.disabled', expect.anything());
  });

  it('throws NotFoundException when flow not in org', async () => {
    const { dataSource, em } = makeDataSource(buildFlow());
    (em.findOne as jest.Mock).mockResolvedValue(null);
    const flowReadRepo = { findOne: jest.fn().mockResolvedValue(null) };
    const validator = { validate: jest.fn().mockResolvedValue([]) } as unknown as FlowGraphValidator;
    const events = { sendMessage: jest.fn() } as unknown as KFEventEmitterV2;
    const sut = new FlowService(flowReadRepo as never, dataSource, validator, events);

    await expect(sut.disable(ORG, 'nonexistent-uuid', ACTOR)).rejects.toThrow('Flow nonexistent-uuid not found');
  });
});

describe('FlowService.enable', () => {
  it('flips isActive to true and emits flow.enabled', async () => {
    const disabledFlow = buildFlow({ isActive: false });
    const enabledFlow = buildFlow({ isActive: true });
    const { dataSource, em } = makeDataSource(disabledFlow);
    (em.findOne as jest.Mock).mockResolvedValue(disabledFlow);
    (em.save as jest.Mock).mockResolvedValue(enabledFlow);
    const flowReadRepo = { findOne: jest.fn().mockResolvedValue(disabledFlow) };
    const validator = { validate: jest.fn().mockResolvedValue([]) } as unknown as FlowGraphValidator;
    const events = { sendMessage: jest.fn().mockResolvedValue(undefined) } as unknown as KFEventEmitterV2;
    const sut = new FlowService(flowReadRepo as never, dataSource, validator, events);

    const result = await sut.enable(ORG, FLOW_ID, ACTOR);

    expect(result.isActive).toBe(true);
    expect(events.sendMessage).toHaveBeenCalledWith(
      'flow.enabled',
      expect.objectContaining({
        flowId: FLOW_ID,
        organizationId: ORG,
        actorUserId: ACTOR,
      }),
    );
  });

  it('is idempotent: second call on already-active flow no-ops, no event', async () => {
    const activeFlow = buildFlow({ isActive: true });
    const { dataSource, em } = makeDataSource(activeFlow);
    (em.findOne as jest.Mock).mockResolvedValue(activeFlow);
    const flowReadRepo = { findOne: jest.fn().mockResolvedValue(activeFlow) };
    const validator = { validate: jest.fn().mockResolvedValue([]) } as unknown as FlowGraphValidator;
    const events = { sendMessage: jest.fn().mockResolvedValue(undefined) } as unknown as KFEventEmitterV2;
    const sut = new FlowService(flowReadRepo as never, dataSource, validator, events);

    const result = await sut.enable(ORG, FLOW_ID, ACTOR);

    expect(result.isActive).toBe(true);
    expect(events.sendMessage).not.toHaveBeenCalledWith('flow.enabled', expect.anything());
  });

  it('throws NotFoundException when flow not in org', async () => {
    const { dataSource, em } = makeDataSource(buildFlow());
    (em.findOne as jest.Mock).mockResolvedValue(null);
    const flowReadRepo = { findOne: jest.fn().mockResolvedValue(null) };
    const validator = { validate: jest.fn().mockResolvedValue([]) } as unknown as FlowGraphValidator;
    const events = { sendMessage: jest.fn() } as unknown as KFEventEmitterV2;
    const sut = new FlowService(flowReadRepo as never, dataSource, validator, events);

    await expect(sut.enable(ORG, 'nonexistent-uuid', ACTOR)).rejects.toThrow('Flow nonexistent-uuid not found');
  });
});

describe('FlowService.listForOrg', () => {
  function buildListSut(findResults: Flow[]) {
    const { dataSource } = makeDataSource(buildFlow());
    const flowReadRepo = {
      findOne: jest.fn(),
      find: jest.fn().mockResolvedValue(findResults),
    };
    const validator = {
      validate: jest.fn().mockResolvedValue([]),
    } as unknown as FlowGraphValidator;
    const events = {
      sendMessage: jest.fn().mockResolvedValue(undefined),
    } as unknown as KFEventEmitterV2;

    const sut = new FlowService(flowReadRepo as never, dataSource, validator, events);

    return { sut, flowReadRepo };
  }

  it('returns slim row metadata for org, excludes data jsonb', async () => {
    const flowA = buildFlow({ flowId: 'flow-a', name: 'A', description: null });
    const flowB = buildFlow({ flowId: 'flow-b', name: 'B', description: 'desc' });
    const { sut, flowReadRepo } = buildListSut([flowA, flowB]);

    const rows = await sut.listForOrg(ORG);

    expect(flowReadRepo.find).toHaveBeenCalledWith(expect.objectContaining({ where: { organizationId: ORG } }));
    expect(rows).toHaveLength(2);
    const a = rows.find((r) => r.name === 'A')!;
    expect(a.description).toBeNull();
    expect(a.isActive).toBe(true);
    expect('data' in a).toBe(false);
  });

  it('sorts by updatedDate DESC (read repo called with correct order)', async () => {
    const now = new Date();
    const earlier = new Date(now.getTime() - 1000);
    const flowFirst = buildFlow({
      flowId: 'flow-first',
      name: 'first',
      standardFields: { createdDate: earlier, updatedDate: earlier } as any,
    });
    const flowSecond = buildFlow({
      flowId: 'flow-second',
      name: 'second',
      standardFields: { createdDate: now, updatedDate: now } as any,
    });
    // Simulate DB returning results already sorted DESC
    const { sut, flowReadRepo } = buildListSut([flowSecond, flowFirst]);

    const rows = await sut.listForOrg(ORG);

    expect(flowReadRepo.find).toHaveBeenCalledWith(
      expect.objectContaining({
        order: { standardFields: { updatedDate: 'DESC' } },
      }),
    );
    expect(rows[0].flowId).toBe('flow-second');
    expect(rows[1].flowId).toBe('flow-first');
  });

  it('isolates by organizationId (scopes where clause)', async () => {
    const myFlow = buildFlow({ flowId: 'mine', name: 'mine', organizationId: ORG });
    const { sut, flowReadRepo } = buildListSut([myFlow]);

    const rows = await sut.listForOrg(ORG);

    expect(flowReadRepo.find).toHaveBeenCalledWith(expect.objectContaining({ where: { organizationId: ORG } }));
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe('mine');
  });

  it('exposes icon and gradient on each row', async () => {
    const flow = buildFlow({ icon: 'Workflow', gradient: '3' } as Partial<Flow>);
    const { sut, flowReadRepo } = buildListSut([flow]);

    const rows = await sut.listForOrg(ORG);

    expect(rows[0]).toEqual(
      expect.objectContaining({ icon: 'Workflow', gradient: '3' }),
    );
  });
});
