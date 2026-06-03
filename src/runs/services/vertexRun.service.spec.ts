import { ConflictException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { COMPONENT_NODE_TYPE, Flow, FlowVersion, type FlowGraph } from '@kineticflux/shared-dto';
import { Executor, defaultRegistry, type ComponentClass } from '@kineticflux/runner';
import { Repository } from 'typeorm';
import { z } from 'zod';
import { VertexRunService } from './vertexRun.service.js';

class EchoComponent {
  static displayName = 'Echo';
  static description = 'Echoes input to output';
  static category = 'utility';
  static icon = 'arrow';
  static inputs = [{ name: 'value', type: 'string' as const }];
  static outputs = [{ name: 'value', type: 'string' as const }];
  static inputSchema = z.object({ value: z.string() });
  static outputSchema = z.object({ value: z.string() });
  build(ctx: { inputs: { value: string } }): Promise<{ value: string }> {
    return Promise.resolve({ value: ctx.inputs.value });
  }
}

describe('VertexRunService', () => {
  let service: VertexRunService;
  let flowReadRepo: jest.Mocked<Pick<Repository<Flow>, 'findOne'>>;
  let flowVersionReadRepo: jest.Mocked<Pick<Repository<FlowVersion>, 'findOne'>>;

  beforeAll(() => {
    if (!defaultRegistry.has('echo')) {
      defaultRegistry.register('echo', EchoComponent as unknown as ComponentClass);
    }
  });

  beforeEach(async () => {
    flowReadRepo = { findOne: jest.fn() };
    flowVersionReadRepo = { findOne: jest.fn() };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [VertexRunService, { provide: getRepositoryToken(Flow, 'read'), useValue: flowReadRepo }, { provide: getRepositoryToken(FlowVersion, 'read'), useValue: flowVersionReadRepo }],
    }).compile();

    service = moduleRef.get(VertexRunService);
  });

  it('runs the named vertex via Executor.runVertex and returns its output', async () => {
    const data: FlowGraph = {
      nodes: [{ id: 'v1', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'echo' } }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    flowReadRepo.findOne.mockResolvedValueOnce({
      flowId: 'flow-1',
      organizationId: 'org-1',
      isActive: true,
      draftVersionId: 'v-1',
      publishedVersionId: 'v-1',
    } as unknown as Flow);
    flowVersionReadRepo.findOne.mockResolvedValueOnce({
      flowVersionId: 'v-1',
      flowId: 'flow-1',
      versionNumber: 1,
      data,
    } as unknown as FlowVersion);

    const out = await service.runVertex('org-1', 'flow-1', 'v1', { value: 'hi' }, 'user-3');
    expect(out).toEqual({ vertexId: 'v1', output: { value: 'hi' } });
  });

  it('throws NotFound when the flow is in a different org', async () => {
    flowReadRepo.findOne.mockResolvedValueOnce(null);
    await expect(service.runVertex('org-x', 'flow-1', 'v1', { value: 'hi' })).rejects.toThrow(NotFoundException);
  });

  it('rejects vertex run with 409 FLOW_DISABLED when flow.isActive is false', async () => {
    const disabledFlow = {
      flowId: 'flow-1',
      organizationId: 'org-1',
      isActive: false,
      draftVersionId: 'v-1',
      publishedVersionId: 'v-1',
    } as unknown as Flow;
    flowReadRepo.findOne.mockResolvedValue(disabledFlow);

    await expect(service.runVertex('org-1', 'flow-1', 'v1', { value: 'hi' })).rejects.toThrow(ConflictException);

    await expect(service.runVertex('org-1', 'flow-1', 'v1', { value: 'hi' })).rejects.toMatchObject({
      response: { code: 'FLOW_DISABLED' },
      status: 409,
    });
  });

  it('uses Executor (smoke) — sanity that runVertex is the entry', () => {
    expect(typeof Executor.runVertex).toBe('function');
  });

  it('scopes the FlowVersion lookup by organizationId (audit svc-Vuln-2)', async () => {
    // PK-only lookup on tenant-scoped tables is the org-leak anti-pattern
    // the org-filter-guard memory flags. FlowVersion is not in TENANT_SCOPED_TABLES
    // so the dev guard does not catch it — the predicate must be explicit.
    const data: FlowGraph = {
      nodes: [{ id: 'v1', type: COMPONENT_NODE_TYPE, position: { x: 0, y: 0 }, data: { componentId: 'echo' } }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    flowReadRepo.findOne.mockResolvedValueOnce({
      flowId: 'flow-1',
      organizationId: 'org-1',
      isActive: true,
      draftVersionId: 'v-1',
      publishedVersionId: 'v-1',
    } as unknown as Flow);
    flowVersionReadRepo.findOne.mockResolvedValueOnce({
      flowVersionId: 'v-1',
      flowId: 'flow-1',
      versionNumber: 1,
      data,
    } as unknown as FlowVersion);

    await service.runVertex('org-1', 'flow-1', 'v1', { value: 'hi' }, 'user-3');

    expect(flowVersionReadRepo.findOne).toHaveBeenCalledWith({
      where: { flowVersionId: 'v-1', organizationId: 'org-1' },
    });
  });

  it('rejects vertex run on a soft-deleted flow — auto-filtered via deletedDate (M15/N3)', async () => {
    // N3: deletedDate is a @DeleteDateColumn, so findOne() auto-appends
    // WHERE deletedDate IS NULL — a soft-deleted flow is excluded (returns null)
    // and the service throws NotFound. No explicit deletedAt predicate is needed.
    flowReadRepo.findOne.mockResolvedValueOnce(null);

    await expect(service.runVertex('org-1', 'flow-1', 'v1', { value: 'hi' })).rejects.toThrow(NotFoundException);

    const whereArg = (flowReadRepo.findOne.mock.calls[0][0] as { where: Record<string, unknown> }).where;
    expect(whereArg).toMatchObject({ flowId: 'flow-1', organizationId: 'org-1' });
    // The explicit predicate is gone — TypeORM's @DeleteDateColumn filter replaces it.
    expect(whereArg).not.toHaveProperty('deletedAt');
  });

  it('returns NotFound when FlowVersion belongs to another org (audit svc-Vuln-2)', async () => {
    flowReadRepo.findOne.mockResolvedValueOnce({
      flowId: 'flow-1',
      organizationId: 'org-1',
      isActive: true,
      draftVersionId: 'v-1',
      publishedVersionId: 'v-1',
    } as unknown as Flow);
    // Cross-org row exists but the WHERE now filters it out, so findOne returns null.
    flowVersionReadRepo.findOne.mockResolvedValueOnce(null);

    await expect(service.runVertex('org-1', 'flow-1', 'v1', { value: 'hi' })).rejects.toThrow(NotFoundException);
  });
});
