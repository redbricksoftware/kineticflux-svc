import type { DiagnosisContext } from './diagnosisContext.util.js';
import { buildDiagnosisMessages, DIAGNOSIS_PROMPT_V1, DIAGNOSIS_MAX_OUTPUT_TOKENS } from './diagnosisPrompt.js';

function makeContext(): DiagnosisContext {
  return {
    runSummary: { flowRunId: 'run-1', flowId: 'flow-1', status: 'FAILED', error: { message: 'boom' }, startedAt: null, finishedAt: null },
    failingVertices: [
      {
        vertexId: 'v-1',
        componentId: 'kineticflux.http_request',
        status: 'FAILED',
        error: { errorType: 'ComponentError', code: 'HTTP_500', message: 'boom', retryable: false, userMessage: null },
        config: { url: 'x' },
        inputSummary: null,
        outputSummary: null,
      },
    ],
    graphSummary: { nodes: [{ id: 'v-1', label: 'Fetch', componentId: 'kineticflux.http_request' }], edges: [] },
    componentNotes: {},
  };
}

describe('buildDiagnosisMessages', () => {
  it('exports a versioned prompt containing the three required section headings', () => {
    expect(DIAGNOSIS_PROMPT_V1).toContain('## Root cause');
    expect(DIAGNOSIS_PROMPT_V1).toContain('## Failing step');
    expect(DIAGNOSIS_PROMPT_V1).toContain('## Suggested fix');
  });

  it('leaves room for reasoning beside the diagnosis', () => {
    expect(DIAGNOSIS_MAX_OUTPUT_TOKENS).toBe(8192);
    expect(buildDiagnosisMessages(makeContext(), true).maxOutputTokens).toBe(8192);
  });

  it('returns a system {text, cacheable} carrying the three headings', () => {
    const req = buildDiagnosisMessages(makeContext(), true);
    expect(req.system.text).toContain('## Root cause');
    expect(req.system.text).toContain('## Failing step');
    expect(req.system.text).toContain('## Suggested fix');
    expect(req.system.cacheable).toBe(true);
  });

  it('honors the cacheable flag (false for Ollama)', () => {
    expect(buildDiagnosisMessages(makeContext(), false).system.cacheable).toBe(false);
  });

  it('embeds the JSON-serialized context as the single user text block', () => {
    const ctx = makeContext();
    const req = buildDiagnosisMessages(ctx, true);
    expect(req.messages).toHaveLength(1);
    expect(req.messages[0].role).toBe('user');
    expect(req.messages[0].content).toEqual([{ kind: 'text', text: JSON.stringify(ctx) }]);
  });
});
