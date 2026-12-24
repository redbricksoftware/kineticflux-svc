import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { FlowRun, FlowRunVertexResult } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { RunInspectorService } from './runInspector.service.js';
import { SECRET_REDACTION_SENTINEL } from '../../assist/tools/mutation/secret-pattern-detector.js';

describe('RunInspectorService', () => {
  let service: RunInspectorService;
  let runsReadRepo: jest.Mocked<Pick<Repository<FlowRun>, 'findOne' | 'createQueryBuilder'>>;
  let qb: {
    where: jest.Mock;
    andWhere: jest.Mock;
    addSelect: jest.Mock;
    orderBy: jest.Mock;
    limit: jest.Mock;
    getOne: jest.Mock;
  };

  beforeEach(async () => {
    // getVertexOutput / getVertexInput / getLatestVertexOutput all build a
    // QueryBuilder so they can addSelect the `select: false` heavy jsonb (H5).
    qb = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      getOne: jest.fn(),
    };
    runsReadRepo = {
      findOne: jest.fn(),
      createQueryBuilder: jest.fn().mockReturnValue(qb),
    };
    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [RunInspectorService, { provide: getRepositoryToken(FlowRun, 'read'), useValue: runsReadRepo }, { provide: getRepositoryToken(FlowRunVertexResult, 'read'), useValue: {} }],
    }).compile();
    service = moduleRef.get(RunInspectorService);
  });

  describe('getVertexOutput', () => {
    it('returns the vertex output when present and addSelects result (H5)', async () => {
      qb.getOne.mockResolvedValueOnce({
        flowRunId: 'fr-1',
        organizationId: 'org-1',
        result: { outputs: { 'v-1': { hello: 'world' } } },
      });
      const out = await service.getVertexOutput('org-1', 'fr-1', 'v-1');
      expect(qb.where).toHaveBeenCalledWith('run.flowRunId = :flowRunId', { flowRunId: 'fr-1' });
      expect(qb.andWhere).toHaveBeenCalledWith('run.organizationId = :organizationId', { organizationId: 'org-1' });
      expect(qb.addSelect).toHaveBeenCalledWith('run.result');
      expect(out).toEqual({ output: { hello: 'world' } });
    });

    it('returns { output: null } when result is null (in-flight)', async () => {
      qb.getOne.mockResolvedValueOnce({
        flowRunId: 'fr-1',
        organizationId: 'org-1',
        result: null,
      });
      const out = await service.getVertexOutput('org-1', 'fr-1', 'v-1');
      expect(out).toEqual({ output: null });
    });

    it('returns { output: null } when the vertexId is missing from outputs', async () => {
      qb.getOne.mockResolvedValueOnce({
        flowRunId: 'fr-1',
        organizationId: 'org-1',
        result: { outputs: { 'other-vertex': {} } },
      });
      const out = await service.getVertexOutput('org-1', 'fr-1', 'v-1');
      expect(out).toEqual({ output: null });
    });

    it('throws NotFoundException for org-mismatch / missing row', async () => {
      qb.getOne.mockResolvedValueOnce(null);
      await expect(service.getVertexOutput('org-x', 'fr-1', 'v-1')).rejects.toThrow(NotFoundException);
    });
  });

  describe('getVertexInput (bug #6)', () => {
    const baseSnapshot = {
      nodes: [
        { id: 'webhook-v', position: { x: 0, y: 0 }, data: { componentId: 'generic.webhook_trigger', path: '/hook' } },
        { id: 'log-v', position: { x: 0, y: 0 }, data: { componentId: 'core.logger', level: 'info' } },
      ],
      edges: [{ id: 'e1', source: 'webhook-v', sourceHandle: 'body', target: 'log-v', targetHandle: 'message' }],
    };

    it('returns static node.data + wired upstream outputs merged by edge, addSelecting flowSnapshot+result (H5)', async () => {
      qb.getOne.mockResolvedValueOnce({
        flowRunId: 'fr-1',
        organizationId: 'org-1',
        flowSnapshot: baseSnapshot,
        result: { outputs: { 'webhook-v': { body: { customerId: 42 }, headers: { 'x-foo': '1' } } } },
      });
      const out = await service.getVertexInput('org-1', 'fr-1', 'log-v');
      expect(qb.addSelect).toHaveBeenCalledWith(['run.flowSnapshot', 'run.result']);
      expect(out.input).toEqual({
        level: 'info',
        message: { customerId: 42 },
      });
    });

    it('strips reserved meta keys (componentId, __handles) from static node.data', async () => {
      qb.getOne.mockResolvedValueOnce({
        flowRunId: 'fr-1',
        organizationId: 'org-1',
        flowSnapshot: {
          nodes: [{ id: 'v-1', position: { x: 0, y: 0 }, data: { componentId: 'core.logger', __handles: { foo: 1 }, level: 'warn' } }],
          edges: [],
        },
        result: { outputs: {} },
      });
      const out = await service.getVertexInput('org-1', 'fr-1', 'v-1');
      expect(out.input).toEqual({ level: 'warn' });
    });

    it('wired edge value overrides a static value of the same input name', async () => {
      qb.getOne.mockResolvedValueOnce({
        flowRunId: 'fr-1',
        organizationId: 'org-1',
        flowSnapshot: {
          nodes: [
            { id: 'a', position: { x: 0, y: 0 }, data: { componentId: 'x.src' } },
            { id: 'b', position: { x: 0, y: 0 }, data: { componentId: 'x.dest', url: 'https://static' } },
          ],
          edges: [{ id: 'e1', source: 'a', sourceHandle: 'body', target: 'b', targetHandle: 'url' }],
        },
        result: { outputs: { a: { body: 'https://wired' } } },
      });
      const out = await service.getVertexInput('org-1', 'fr-1', 'b');
      expect(out.input).toEqual({ url: 'https://wired' });
    });

    it('skips edges where upstream output is not present (upstream did not run)', async () => {
      qb.getOne.mockResolvedValueOnce({
        flowRunId: 'fr-1',
        organizationId: 'org-1',
        flowSnapshot: baseSnapshot,
        result: { outputs: {} },
      });
      const out = await service.getVertexInput('org-1', 'fr-1', 'log-v');
      expect(out.input).toEqual({ level: 'info' });
    });

    it('returns { input: null } when vertex is not in the snapshot', async () => {
      qb.getOne.mockResolvedValueOnce({
        flowRunId: 'fr-1',
        organizationId: 'org-1',
        flowSnapshot: baseSnapshot,
        result: { outputs: {} },
      });
      const out = await service.getVertexInput('org-1', 'fr-1', 'ghost-v');
      expect(out.input).toBeNull();
    });

    it('throws NotFoundException for org-mismatch / missing row', async () => {
      qb.getOne.mockResolvedValueOnce(null);
      await expect(service.getVertexInput('org-x', 'fr-1', 'v-1')).rejects.toThrow(NotFoundException);
    });
  });

  describe('getError', () => {
    it('returns the terminal error JSON when present', async () => {
      const err = { type: 'ComponentExecutionError', message: 'boom', stack: '...', details: { vertexId: 'v-2', componentType: 'http_request' } };
      // getError now uses createQueryBuilder (svc-07-F1); mock qb.getOne, not findOne.
      qb.getOne.mockResolvedValueOnce({
        flowRunId: 'fr-1',
        organizationId: 'org-1',
        error: err,
      });
      const out = await service.getError('org-1', 'fr-1');
      expect(out).toEqual({ error: err });
    });

    it('returns { error: null } when the column is null', async () => {
      qb.getOne.mockResolvedValueOnce({
        flowRunId: 'fr-1',
        organizationId: 'org-1',
        error: null,
      });
      const out = await service.getError('org-1', 'fr-1');
      expect(out).toEqual({ error: null });
    });

    it('throws NotFoundException for org-mismatch / missing row', async () => {
      qb.getOne.mockResolvedValueOnce(null);
      await expect(service.getError('org-x', 'fr-1')).rejects.toThrow(NotFoundException);
    });

    it('svc-07-F1: passes flowId andWhere when opts.flowId is provided', async () => {
      qb.getOne.mockResolvedValueOnce({ flowRunId: 'fr-1', organizationId: 'org-1', error: null });
      await service.getError('org-1', 'fr-1', { flowId: 'flow-abc' });
      expect(qb.andWhere).toHaveBeenCalledWith('run.flowId = :flowId', { flowId: 'flow-abc' });
    });

    it('svc-07-F1: does not add flowId andWhere when opts.flowId is absent', async () => {
      qb.getOne.mockResolvedValueOnce({ flowRunId: 'fr-1', organizationId: 'org-1', error: null });
      await service.getError('org-1', 'fr-1');
      const flowIdCalls = qb.andWhere.mock.calls.filter((c: unknown[]) => (c[0] as string).includes('flowId'));
      expect(flowIdCalls).toHaveLength(0);
    });

    // NEW-W4-svc-runerror-not-redacted: verify redactSecretsDeep is applied.
    // If the `redactSecretsDeep(rawError)` call is removed from getError(), this
    // test fails because the sensitive fields would be returned as-is.
    it('redacts sensitive top-level keys (apiKey, token) while preserving non-sensitive ones (message)', async () => {
      qb.getOne.mockResolvedValueOnce({
        flowRunId: 'fr-1',
        organizationId: 'org-1',
        error: {
          message: 'auth failure',
          apiKey: 'sk_live_abc123',
          type: 'ConnectorError',
        },
      });
      const out = await service.getError('org-1', 'fr-1');
      // non-sensitive field passes through unchanged
      expect((out.error as Record<string, unknown>)['message']).toBe('auth failure');
      expect((out.error as Record<string, unknown>)['type']).toBe('ConnectorError');
      // sensitive key must be replaced with the redaction sentinel
      expect((out.error as Record<string, unknown>)['apiKey']).toBe(SECRET_REDACTION_SENTINEL);
    });

    it('redacts sensitive keys nested inside the error object (e.g. details.token)', async () => {
      qb.getOne.mockResolvedValueOnce({
        flowRunId: 'fr-1',
        organizationId: 'org-1',
        error: {
          message: 'connector error',
          details: {
            vertexId: 'v-slack',
            token: 'xoxb-secret-value',
          },
        },
      });
      const out = await service.getError('org-1', 'fr-1');
      const details = (out.error as Record<string, unknown>)['details'] as Record<string, unknown>;
      // non-sensitive nested field is preserved
      expect(details['vertexId']).toBe('v-slack');
      // nested sensitive key is redacted
      expect(details['token']).toBe(SECRET_REDACTION_SENTINEL);
    });

    // WEB-SEC-006/007: a secret interpolated INLINE into the free-text message or
    // stack is neither a secret-named key nor a whole-value secret, so
    // redactSecretsDeep alone would let it through. getError also runs
    // redactSecretsFromText over the message/stack fields to scrub such tokens.
    it('scrubs inline secret-shaped tokens from the free-text message and stack', async () => {
      qb.getOne.mockResolvedValueOnce({
        flowRunId: 'fr-1',
        organizationId: 'org-1',
        error: {
          type: 'ComponentExecutionError',
          message: 'invalid credentials: xoxb-1234567890abcdefghij was rejected',
          stack: 'Error: boom\n    at retry\n    key sk-ant-api03-abcdefghij0123456789 used',
          details: { vertexId: 'v-2' },
        },
      });
      const out = await service.getError('org-1', 'fr-1');
      const e = out.error as { message: string; stack: string };
      // the inline Slack token is gone; the surrounding prose is preserved
      expect(e.message).not.toContain('xoxb-1234567890abcdefghij');
      expect(e.message).toContain(SECRET_REDACTION_SENTINEL);
      expect(e.message).toContain('invalid credentials:');
      // the inline Anthropic key in the stack is gone; frame structure preserved
      expect(e.stack).not.toContain('sk-ant-api03-abcdefghij0123456789');
      expect(e.stack).toContain(SECRET_REDACTION_SENTINEL);
      expect(e.stack).toContain('Error: boom');
    });
  });

  describe('getLatestVertexOutput', () => {
    it('returns the latest run output keyed by vertexId', async () => {
      const finishedAt = new Date('2026-05-15T12:00:00Z');
      qb.getOne.mockResolvedValueOnce({
        flowRunId: 'fr-2',
        organizationId: 'org-1',
        flowId: 'flow-1',
        finishedAt,
        enqueuedAt: new Date('2026-05-15T11:50:00Z'),
        result: { outputs: { 'v-1': { response: 'hello' } } },
      });
      const out = await service.getLatestVertexOutput('org-1', 'flow-1', 'v-1');
      expect(runsReadRepo.createQueryBuilder).toHaveBeenCalledWith('run');
      expect(qb.where).toHaveBeenCalledWith('run.organizationId = :organizationId', { organizationId: 'org-1' });
      expect(qb.andWhere).toHaveBeenCalledWith('run.flowId = :flowId', { flowId: 'flow-1' });
      expect(qb.andWhere).toHaveBeenCalledWith(expect.stringContaining("ELSE run.result -> 'outputs' -> :vertexId IS NOT NULL"), { vertexId: 'v-1', envelope: 'FLOW_OUTPUTS' });
      expect(qb.addSelect).toHaveBeenCalledWith('run.result');
      expect(qb.orderBy).toHaveBeenCalledWith('run.enqueuedAt', 'DESC');
      expect(qb.limit).toHaveBeenCalledWith(1);
      expect(out).toEqual({
        flowRunId: 'fr-2',
        output: { response: 'hello' },
        capturedAt: '2026-05-15T12:00:00.000Z',
      });
    });

    it('leaves out what was too large to keep, and says so (svc-1028-04)', async () => {
      const note = { truncated: true, note: 'Too large to keep for the run history (2000000 bytes).' };
      const latest = (output: unknown) => {
        qb.getOne.mockResolvedValueOnce({ flowRunId: 'fr-2', finishedAt: null, enqueuedAt: null, result: { outputs: { 'v-1': output } } });
        return service.getLatestVertexOutput('org-1', 'flow-1', 'v-1');
      };
      expect(await latest({ body: note, status: 200 })).toEqual({ flowRunId: 'fr-2', output: { status: 200 }, capturedAt: null, notKept: { everything: false, fields: ['body'] } });
      expect(await latest(note)).toEqual({ flowRunId: 'fr-2', output: null, capturedAt: null, notKept: { everything: true, fields: [] } });
    });

    it('falls back to enqueuedAt when finishedAt is null', async () => {
      qb.getOne.mockResolvedValueOnce({
        flowRunId: 'fr-3',
        flowId: 'flow-1',
        finishedAt: null,
        enqueuedAt: new Date('2026-05-15T11:50:00Z'),
        result: { outputs: { 'v-1': { response: 'partial' } } },
      });
      const out = await service.getLatestVertexOutput('org-1', 'flow-1', 'v-1');
      expect(out.capturedAt).toBe('2026-05-15T11:50:00.000Z');
    });

    it('returns null envelope when no run has produced output for the vertex', async () => {
      qb.getOne.mockResolvedValueOnce(null);
      const out = await service.getLatestVertexOutput('org-1', 'flow-1', 'v-1');
      expect(out).toEqual({ flowRunId: null, output: null, capturedAt: null });
    });
  });
});
