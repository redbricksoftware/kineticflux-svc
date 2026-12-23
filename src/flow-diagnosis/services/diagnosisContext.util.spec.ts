import type { FlowRunVertexResultDTO } from '@kineticflux/shared-dto/runs/flowRunVertexResult.dto';
import type { FlowGraph } from '@kineticflux/shared-dto/runs/flow.entity';
import { VertexResultStatusENUM } from '@kineticflux/shared-dto';
import { buildDiagnosisContext, type DiagnosisContextInput } from './diagnosisContext.util.js';

const FLOW_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const RUN_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';

function makeGraph(): FlowGraph {
  return {
    nodes: [
      {
        id: 'v-http',
        type: 'component',
        position: { x: 0, y: 0 },
        // Config carries BOTH secret-named keys (must be stripped) and safe fields.
        data: { componentId: 'kineticflux.http_request', label: 'Fetch order', url: 'https://api.example.com', apiKey: 'sk-ant-abcdefghijklmnopqrstuvwxyz012345', method: 'GET' },
      },
      {
        id: 'v-slack',
        type: 'component',
        position: { x: 100, y: 0 },
        data: { componentId: 'slack.postMessage', label: 'Notify', channel: '#ops', token: 'xoxb-should-be-stripped', nested: { password: 'p', keep: 'yes' } },
      },
    ],
    edges: [{ id: 'e1', source: 'v-http', target: 'v-slack' }],
  };
}

function makeVertex(over: Partial<FlowRunVertexResultDTO> = {}): FlowRunVertexResultDTO {
  return {
    vertexId: 'v-http',
    componentId: 'kineticflux.http_request',
    status: VertexResultStatusENUM.FAILED,
    error: { errorType: 'ComponentError', code: 'HTTP_500', message: 'boom', retryable: false, userMessage: null },
    inputSummary: { keys: ['url', 'method'], size: 128 },
    outputSummary: { keys: ['status', 'body'], size: 256 },
    ...over,
  } as unknown as FlowRunVertexResultDTO;
}

function makeInput(over: Partial<DiagnosisContextInput> = {}): DiagnosisContextInput {
  return {
    run: {
      flowRunId: RUN_ID,
      flowId: FLOW_ID,
      status: 'FAILED',
      error: { type: 'ComponentError', code: 'HTTP_500', message: 'boom' },
      startedAt: '2026-07-24T00:00:00.000Z',
      finishedAt: '2026-07-24T00:00:05.000Z',
      flowSnapshot: makeGraph(),
    },
    vertexResults: [makeVertex(), makeVertex({ vertexId: 'v-slack', componentId: 'slack.postMessage', status: VertexResultStatusENUM.BUILT, error: null })],
    componentNotes: {
      'kineticflux.http_request': { aiSummary: 'Makes an HTTP request.', aiSystemPromptNotes: 'Check the URL + auth.' },
    },
    ...over,
  };
}

describe('buildDiagnosisContext', () => {
  it('assembles the four top-level sections', () => {
    const ctx = buildDiagnosisContext(makeInput());
    expect(Object.keys(ctx).sort()).toEqual(['componentNotes', 'failingVertices', 'graphSummary', 'runSummary']);
    expect(ctx.runSummary).toMatchObject({ flowRunId: RUN_ID, flowId: FLOW_ID, status: 'FAILED' });
    expect(ctx.graphSummary.nodes).toHaveLength(2);
    expect(ctx.graphSummary.edges).toEqual([{ source: 'v-http', target: 'v-slack' }]);
  });

  it('includes only FAILED/TIMED_OUT vertices as failingVertices', () => {
    const ctx = buildDiagnosisContext(makeInput());
    expect(ctx.failingVertices.map((v) => v.vertexId)).toEqual(['v-http']);
  });

  it('includes the failing vertex config but STRIPS secret-named keys (apiKey/token/secret/password/credential)', () => {
    const ctx = buildDiagnosisContext(makeInput());
    const cfg = ctx.failingVertices[0].config;
    // Safe fields survive.
    expect(cfg.url).toBe('https://api.example.com');
    expect(cfg.method).toBe('GET');
    expect(cfg.componentId).toBe('kineticflux.http_request');
    // Secret-named key is ABSENT (removed, not sentinel-replaced).
    expect('apiKey' in cfg).toBe(false);
  });

  it('strips secret-named keys at any nesting depth', () => {
    const ctx = buildDiagnosisContext(
      makeInput({
        vertexResults: [makeVertex({ vertexId: 'v-slack', componentId: 'slack.postMessage' })],
      }),
    );
    const cfg = ctx.failingVertices[0].config;
    expect('token' in cfg).toBe(false);
    const nested = cfg.nested as Record<string, unknown>;
    expect('password' in nested).toBe(false);
    expect(nested.keep).toBe('yes');
  });

  it('passes inputSummary/outputSummary through as-is ({keys,size} shapes)', () => {
    const ctx = buildDiagnosisContext(makeInput());
    expect(ctx.failingVertices[0].inputSummary).toEqual({ keys: ['url', 'method'], size: 128 });
    expect(ctx.failingVertices[0].outputSummary).toEqual({ keys: ['status', 'body'], size: 256 });
  });

  it('never emits full-payload keys (inputPayload/outputPayload) anywhere in the context', () => {
    const ctx = buildDiagnosisContext(makeInput());
    const serialized = JSON.stringify(ctx);
    expect(serialized).not.toContain('inputPayload');
    expect(serialized).not.toContain('outputPayload');
  });

  it('embeds resolved componentNotes verbatim', () => {
    const ctx = buildDiagnosisContext(makeInput());
    expect(ctx.componentNotes['kineticflux.http_request']).toEqual({ aiSummary: 'Makes an HTTP request.', aiSystemPromptNotes: 'Check the URL + auth.' });
  });

  it('runs redactSecretsDeep defense-in-depth: a raw secret VALUE under an innocuous key is sentinel-redacted', () => {
    // `url` is not a sensitive key name, so key-stripping keeps it; the value looks
    // like an Anthropic key, so the final redactSecretsDeep pass must sentinel it.
    const input = makeInput();
    (input.run.flowSnapshot!.nodes[0].data as Record<string, unknown>).url = 'sk-ant-abcdefghijklmnopqrstuvwxyz012345';
    const ctx = buildDiagnosisContext(input);
    const cfg = ctx.failingVertices[0].config;
    expect(cfg.url).toBe('[REDACTED]');
  });

  // svc-051-02: the prompt goes to the model provider of the organisation, so a credential inside a text must not be in it.
  describe('credentials inside texts', () => {
    const KEY = 'sk-ant-abcdefghijklmnopqrstuvwxyz012345';
    const withConfig = (data: Record<string, unknown>): string => {
      const input = makeInput();
      input.run.flowSnapshot!.nodes[0].data = { componentId: 'kineticflux.http_request', label: 'Fetch order', ...data };
      return JSON.stringify(buildDiagnosisContext(input));
    };

    it.each([
      ['a key in a sentence', { body: `call it with ${KEY} please` }, KEY],
      ['headers as JSON', { headers: '{"Authorization":"Basic dXNlcjpodW50ZXIy","Accept":"text/plain"}' }, 'dXNlcjpodW50ZXIy'],
      ['headers as JSON with a short key', { headers: '{"X-Api-Key":"hunter2"}' }, 'hunter2'],
      ['headers as rows', { headers: [{ key: 'X-Api-Key', value: 'hunter2' }] }, 'hunter2'],
      ['a password in an address', { url: 'https://bob:hunter2hunter@api.example.com/orders' }, 'hunter2hunter'],
      ['a parameter of an address', { url: 'https://api.example.com/orders?limit=5&api_key=hunter2hunter' }, 'hunter2hunter'],
    ])('hides %s in the configuration', (_what, data, secret) => {
      expect(withConfig(data)).not.toContain(secret);
    });

    it('hides them in the error of the run and of the step', () => {
      const message = `GET https://api.example.com/orders?api_key=hunter2hunter failed for ${KEY}`;
      const input = makeInput({ vertexResults: [makeVertex({ error: { errorType: 'ComponentError', code: 'HTTP_500', message, retryable: false, userMessage: message } })] });
      input.run.error = { type: 'ComponentError', message };
      const text = JSON.stringify(buildDiagnosisContext(input));
      expect(text).not.toContain('hunter2hunter');
      expect(text).not.toContain(KEY);
      expect(text).toContain('https://api.example.com/orders');
    });

    it('keeps what the diagnosis needs', () => {
      const data = { url: 'https://api.example.com/orders?limit=5', headers: '{"Accept":"text/plain"}', method: 'GET', prompt: 'Summarize the order in one sentence.', timeoutMs: 5000 };
      const input = makeInput();
      input.run.flowSnapshot!.nodes[0].data = { componentId: 'kineticflux.http_request', label: 'Fetch order', ...data };
      expect(buildDiagnosisContext(input).failingVertices[0].config).toMatchObject(data);
    });
  });
});
