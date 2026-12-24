import type { Server } from 'node:http';
import { Test } from '@nestjs/testing';
import { INestApplication, NotFoundException, HttpException, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { CostEstimatorController } from './cost-estimator.controller.js';
import { CostEstimatorService } from './cost-estimator.service.js';
import { FlowSampleSizesService } from './flow-sample-sizes.service.js';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Flow } from '@kineticflux/shared-dto/runs/flow.entity';
import type { FlowGraph } from '@kineticflux/shared-dto/runs/flow.entity';
import { FlowRunVertexResult } from '@kineticflux/shared-dto/runs/flowRunVertexResult.entity';
import { FlowRun } from '@kineticflux/shared-dto/runs/flowRun.entity';
import { AccessTokenGuard } from '../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../auth/guards/permissionsREST.guard.js';

describe('CostEstimatorController', () => {
  let ctrl: CostEstimatorController;
  let app: INestApplication;
  let svc: { estimate: jest.Mock<unknown, [{ sampleArrayLengthsByLoopVertexId?: Record<string, number> }, ...unknown[]]>; computeMissingSampleVertexIds: jest.Mock; propagate: jest.Mock };
  let flowSampleSizesSvc: { compute: jest.Mock };
  let flowRepo: { findOne: jest.Mock };
  let runRepo: { findOne: jest.Mock };
  let resultRepo: { find: jest.Mock };

  beforeEach(async () => {
    svc = { estimate: jest.fn<unknown, [{ sampleArrayLengthsByLoopVertexId?: Record<string, number> }, ...unknown[]]>(), computeMissingSampleVertexIds: jest.fn(), propagate: jest.fn() };
    flowSampleSizesSvc = { compute: jest.fn().mockResolvedValue({ sampleSizesByVertexId: {}, sourcedFromRunId: null, sampleArrayLengthsByLoopVertexId: {}, atLimitVertexIds: [] }) };
    flowRepo = { findOne: jest.fn() };
    runRepo = { findOne: jest.fn() };
    resultRepo = { find: jest.fn() };

    const module = await Test.createTestingModule({
      controllers: [CostEstimatorController],
      providers: [
        { provide: CostEstimatorService, useValue: svc },
        { provide: FlowSampleSizesService, useValue: flowSampleSizesSvc },
        { provide: getRepositoryToken(Flow, 'read'), useValue: flowRepo },
        { provide: getRepositoryToken(FlowRun, 'read'), useValue: runRepo },
        { provide: getRepositoryToken(FlowRunVertexResult, 'read'), useValue: resultRepo },
      ],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .compile();
    ctrl = module.get(CostEstimatorController);
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }));
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  describe('estimate', () => {
    const flowData: FlowGraph = { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };

    it('returns service result on happy path', async () => {
      flowRepo.findOne.mockResolvedValue({ flowId: 'f1', organizationId: 'o1' });
      svc.propagate.mockReturnValue({ outputCharSize: new Map(), missingSampleVertexIds: [] });
      svc.estimate.mockReturnValue({ perVertex: [], total: { lowUsd: '0.000000', expectedUsd: '0.000000', highUsd: '0.000000' }, warnings: [] });
      const r = await ctrl.estimate('o1', 'f1', { flowData, sampleSizesByVertexId: {} });
      expect(r.total.expectedUsd).toBe('0.000000');
      // Dedup: controller should run propagate exactly once and pass it to estimate.
      expect(svc.propagate).toHaveBeenCalledTimes(1);
      expect(svc.estimate).toHaveBeenCalledTimes(1);
    });

    it('merges sampleArrayLengthsByLoopVertexId from FlowSampleSizesService into estimate call', async () => {
      flowRepo.findOne.mockResolvedValue({ flowId: 'f1', organizationId: 'o1' });
      flowSampleSizesSvc.compute.mockResolvedValue({
        sampleSizesByVertexId: {},
        sourcedFromRunId: 'r1',
        sampleArrayLengthsByLoopVertexId: { loop1: 42 },
        atLimitVertexIds: [],
      });
      svc.propagate.mockReturnValue({ outputCharSize: new Map(), missingSampleVertexIds: [] });
      svc.estimate.mockReturnValue({ perVertex: [], total: { lowUsd: '0.000000', expectedUsd: '0.000000', highUsd: '0.000000' }, warnings: [] });
      await ctrl.estimate('o1', 'f1', { flowData, sampleSizesByVertexId: {} });
      // estimate should be called with the merged sampleArrayLengthsByLoopVertexId
      const estimateCall = svc.estimate.mock.calls[0][0];
      expect(estimateCall.sampleArrayLengthsByLoopVertexId).toEqual({ loop1: 42 });
    });

    it('names the sizes that are only a lower bound, unless the client has a size of its own for them (svc-047-08)', async () => {
      flowRepo.findOne.mockResolvedValue({ flowId: 'f1', organizationId: 'o1' });
      flowSampleSizesSvc.compute.mockResolvedValue({ sampleSizesByVertexId: { v1: 10_000, v2: 10_000 }, sourcedFromRunId: 'r1', sampleArrayLengthsByLoopVertexId: {}, atLimitVertexIds: ['v1', 'v2'] });
      svc.propagate.mockReturnValue({ outputCharSize: new Map(), missingSampleVertexIds: [] });
      await ctrl.estimate('o1', 'f1', { flowData, sampleSizesByVertexId: { v1: 10_000, v2: 400_000 } });
      expect(svc.estimate.mock.calls[0][0]).toMatchObject({ atLimitVertexIds: ['v1'] });
    });

    it('throws NotFound for cross-org flow', async () => {
      flowRepo.findOne.mockResolvedValue(null);
      await expect(ctrl.estimate('other-org', 'f1', { flowData, sampleSizesByVertexId: {} })).rejects.toThrow(NotFoundException);
    });

    it('throws 422-shaped exception when sample sizes are missing', async () => {
      flowRepo.findOne.mockResolvedValue({ flowId: 'f1', organizationId: 'o1' });
      svc.propagate.mockReturnValue({ outputCharSize: new Map(), missingSampleVertexIds: ['v1'] });
      await expect(ctrl.estimate('o1', 'f1', { flowData, sampleSizesByVertexId: {} })).rejects.toThrow(HttpException);
      // estimate should NOT be called when sample sizes are missing.
      expect(svc.estimate).not.toHaveBeenCalled();
    });
  });

  it('estimates an older LLM step with the own provider that its run goes on with, not with the managed models (D122, D136)', async () => {
    flowRepo.findOne.mockResolvedValue({ flowId: 'f1' });
    svc.propagate.mockReturnValue({ missingSampleVertexIds: [] });
    const data = { componentId: 'kineticflux.llm', componentVersion: 2, provider: 'openai', openaiCredential: '11111111-1111-4111-8111-111111111111', model: 'gpt-6-luna' };
    const flowData: FlowGraph = { nodes: [{ id: 'llm', type: 'component', position: { x: 0, y: 0 }, data }], edges: [] };
    await ctrl.estimate('o1', 'f1', { flowData, sampleSizesByVertexId: {} });
    const moved = expect.objectContaining({ nodes: [expect.objectContaining({ data: expect.objectContaining({ modelSource: 'BYO' }) as unknown })] }) as unknown;
    expect(svc.propagate).toHaveBeenCalledWith(moved, {});
    expect(svc.estimate).toHaveBeenCalledWith(expect.objectContaining({ flowData: moved }), expect.anything());
  });

  describe('getSampleSizes', () => {
    it('returns empty record when no successful run exists', async () => {
      flowRepo.findOne.mockResolvedValue({ flowId: 'f1', organizationId: 'o1' });
      flowSampleSizesSvc.compute.mockResolvedValue({ sampleSizesByVertexId: {}, sourcedFromRunId: null, sampleArrayLengthsByLoopVertexId: {}, atLimitVertexIds: ['v9'] });
      const r = await ctrl.getSampleSizes('o1', 'f1');
      expect(r).toEqual({ sampleSizesByVertexId: {}, sourcedFromRunId: null, sampleArrayLengthsByLoopVertexId: {} });
    });

    it('delegates to FlowSampleSizesService.compute with org and flow ids', async () => {
      flowRepo.findOne.mockResolvedValue({ flowId: 'f1', organizationId: 'o1' });
      flowSampleSizesSvc.compute.mockResolvedValue({ sampleSizesByVertexId: { v1: 100 }, sourcedFromRunId: 'r1', sampleArrayLengthsByLoopVertexId: { loop: 5 } });
      const r = await ctrl.getSampleSizes('o1', 'f1');
      expect(flowSampleSizesSvc.compute).toHaveBeenCalledWith('o1', 'f1');
      expect(r.sampleSizesByVertexId).toEqual({ v1: 100 });
      expect(r.sampleArrayLengthsByLoopVertexId).toEqual({ loop: 5 });
    });
  });

  describe('client-supplied numerics never reach the estimator as garbage', () => {
    const ORG = '00000000-0000-0000-0000-000000000000';
    const FLOW = '11111111-1111-4111-8111-111111111111';

    beforeEach(() => {
      flowRepo.findOne.mockResolvedValue({ flowId: FLOW, organizationId: ORG });
      svc.propagate.mockReturnValue({ outputCharSize: new Map(), missingSampleVertexIds: [] });
      svc.estimate.mockReturnValue({ perVertex: [], total: { lowUsd: '0.000000', expectedUsd: '0.000000', highUsd: '0.000000' }, warnings: [] });
    });

    async function post(body: unknown) {
      return request(app.getHttpServer() as Server)
        .post(`/organizations/${ORG}/flows/${FLOW}/cost-estimate`)
        .send(body as object);
    }

    it('400s a non-numeric sample size and names the offending vertex', async () => {
      const res = await post({ flowData: { nodes: [], edges: [] }, sampleSizesByVertexId: { v1: 'huge' } });
      expect(res.status).toBe(400);
      const messages = (res.body as { message: string[] }).message;
      expect(messages.join(' ')).toContain('sampleSizesByVertexId["v1"] must be a finite number between 0 and 1000000000');
      expect(svc.estimate).not.toHaveBeenCalled();
    });

    it('400s an Infinity smuggled in as a JSON numeric literal', async () => {
      // JSON has no Infinity literal, but 1e999 parses to one — so this is a
      // wire-reachable value, not a synthetic one.
      const res = await post(JSON.parse('{"flowData":{"nodes":[],"edges":[]},"sampleSizesByVertexId":{},"iterationsByLoopVertexId":{"loop":1e999}}'));
      expect(res.status).toBe(400);
      expect(svc.estimate).not.toHaveBeenCalled();
    });

    it('400s a negative iteration override', async () => {
      const res = await post({ flowData: { nodes: [], edges: [] }, sampleSizesByVertexId: {}, expectedIterationsByAgentVertexId: { agent: -4 } });
      expect(res.status).toBe(400);
    });

    it('still accepts a large-but-plausible override — svc clamps and warns rather than 400ing', async () => {
      const res = await post({ flowData: { nodes: [], edges: [] }, sampleSizesByVertexId: {}, iterationsByLoopVertexId: { loop: 250_000 } });
      expect(res.status).toBe(201);
      expect(svc.estimate).toHaveBeenCalled();
    });
  });

  describe('UUID validation — ParseUUIDPipe on @Param', () => {
    it('rejects non-UUID orgId on POST /cost-estimate with 400', async () => {
      const res = await request(app.getHttpServer() as Server)
        .post('/organizations/not-a-uuid/flows/00000000-0000-0000-0000-000000000000/cost-estimate')
        .send({ flowData: {}, sampleSizesByVertexId: {} });
      expect(res.status).toBe(400);
    });

    it('rejects non-UUID flowId on POST /cost-estimate with 400', async () => {
      const res = await request(app.getHttpServer() as Server)
        .post('/organizations/00000000-0000-0000-0000-000000000000/flows/not-a-uuid/cost-estimate')
        .send({ flowData: {}, sampleSizesByVertexId: {} });
      expect(res.status).toBe(400);
    });

    it('rejects non-UUID flowId on GET /cost-estimate/sample-sizes with 400', async () => {
      const res = await request(app.getHttpServer() as Server).get('/organizations/00000000-0000-0000-0000-000000000000/flows/not-a-uuid/cost-estimate/sample-sizes');
      expect(res.status).toBe(400);
    });

    it('rejects non-UUID orgId on GET /cost-estimate/sample-sizes with 400', async () => {
      const res = await request(app.getHttpServer() as Server).get('/organizations/not-a-uuid/flows/00000000-0000-0000-0000-000000000000/cost-estimate/sample-sizes');
      expect(res.status).toBe(400);
    });
  });
});
