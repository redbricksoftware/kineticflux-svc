import type { FlowRunVertexResultDTO } from '@kineticflux/shared-dto/runs/flowRunVertexResult.dto';
import type { FlowGraph } from '@kineticflux/shared-dto/runs/flow.entity';
import { VertexResultStatusENUM } from '@kineticflux/shared-dto';
import { buildDiagnosisContext, DIAGNOSIS_CONTEXT_MAX_CHARS, type DiagnosisContextInput } from './diagnosisContext.util.js';
import { slowness } from '../../../test/helpers/cpuSeconds.js';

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
    expect(ctx.failingVertices[0].failures[0].samples[0].inputSummary).toEqual({ keys: ['url', 'method'], size: 128 });
    expect(ctx.failingVertices[0].failures[0].samples[0].outputSummary).toEqual({ keys: ['status', 'body'], size: 256 });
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

    // What a reader of the flow may see, but the model provider must not get.
    it.each<[string, Record<string, unknown>, string]>([
      ...['pwd', 'passwd', 'pass', 'passphrase', 'auth', 'jwt', 'smtpPass', 'db_pwd', 'basicAuth', 'pin', 'sas', 'pw', 'creds', 'otp', 'session', 'dsn', 'connectionString', 'db_connection_string', 'authHeader'].map(
        (name): [string, Record<string, unknown>, string] => [`the name ${name}`, { [name]: 'hunter2' }, 'hunter2'],
      ),
      ['a number as a password', { pwd: 48151623 }, '48151623'],
      ['a PIN in a sentence', { body: 'the pin is 481516' }, '481516'],
      ['a list under its name', { apiKeys: ['hunter2', 'hunter3'] }, 'hunter'],
      ['an object under its name', { secrets: { a: 'hunter2' } }, 'hunter2'],
      ['what is in auth', { auth: { type: 'basic', login: 'bob', value: 'hunter2' } }, 'hunter2'],
      ['a row with header and val', { rows: [{ header: 'X-Api-Key', val: 'hunter2' }] }, 'hunter2'],
      ['a row with name and value', { rows: [{ name: 'pwd', value: 'hunter2' }] }, 'hunter2'],
      ['a pair', { headers: [['X-Api-Key', 'hunter2']] }, 'hunter2'],
      ['a flat list of headers', { rawHeaders: ['Accept', 'text/plain', 'X-Api-Key', 'hunter2'] }, 'hunter2'],
      ['the arguments of a command', { args: ['--host', 'db', '--password', 'hunter2'] }, 'hunter2'],
      ['?pass=', { url: 'https://a.example.com/x?pass=hunter2' }, 'hunter2'],
      ['?code=', { url: 'https://a.example.com/x?code=hunter2' }, 'hunter2'],
      ['?api%5Fkey=', { url: 'https://a.example.com/x?api%5Fkey=hunter2' }, 'hunter2'],
      ['?api%255Fkey=', { url: 'https://a.example.com/x?a=1&api%255Fkey=hunter2' }, 'hunter2'],
      ['a sentence', { body: 'Log in, the password is hunter2.' }, 'hunter2'],
      ['a sentence with quotes', { body: 'the passphrase is "correct-horse"' }, 'correct-horse'],
      ['a command line', { cmd: 'mysql --password hunter2 -h db' }, 'hunter2'],
      ['a command line with =', { cmd: 'tool --db-passwd=hunter2 run' }, 'hunter2'],
      ['the user of curl', { cmd: 'curl -u bob:hunter2 https://a.example.com' }, 'hunter2'],
      ['SQL', { sql: "CREATE USER bob WITH PASSWORD 'hun ter2'" }, 'hun ter2'],
      ['SQL of MySQL', { sql: "ALTER USER bob IDENTIFIED BY 'hun ter2'" }, 'hun ter2'],
      ['a line of a configuration', { env: 'HOST=db\nPWD=hunter2\nDEBUG=1' }, 'hunter2'],
      ['JSON that is broken off', { body: '{"user":"bob","pwd":"hunter2","rest":' }, 'hunter2'],
      ['JSON in JSON', { body: JSON.stringify({ inner: JSON.stringify({ jwt: 'hunter2' }) }) }, 'hunter2'],
      ['the name of a property', { map: { Xk29fQpL7vTz81mNbR4c: 'Bob' } }, 'Xk29fQpL7vTz81mNbR4c'],
      ['the path of an unknown address', { url: 'https://hooks.example.com/services/T012/Xk29fQpL7vTz81mNbR4c' }, 'Xk29fQpL7vTz81mNbR4c'],
    ])('hides %s from the model', (_what, data, secret) => {
      const asError = makeInput({ vertexResults: [makeVertex({ error: { errorType: 'E', code: 'E', message: 'boom', retryable: false, userMessage: null, details: data } as never })] });
      asError.run.error = { type: 'E', details: data };
      expect(withConfig(data)).not.toContain(secret);
      expect(JSON.stringify(buildDiagnosisContext(asError))).not.toContain(secret);
    });

    it.each<[string, Record<string, unknown>]>([
      ['names that only look alike', { author: 'Jane Doe', bypass: 'yes please', authType: 'BEARER', keyboard: 'qwerty', passengers: 'two of them' }],
      ['what an error says of a password', { m1: 'the password is wrong', m2: 'password is required', m3: 'Your password is too short', m4: 'the token is expired', m5: 'auth: connection refused' }],
      ['how to sign in', { auth: 'none', nested: { auth: { type: 'basic' } } }],
      ['counts', { maxOutput: 500, pass: 3, text: 'pass: 3, fail: 1' }],
      ['references', { pwd: '{{ steps.a.value }}' }],
      ['a status and a page', { url: 'https://a.example.com/orders?code=404&page=2&author=jane' }],
      ['words and ids in a path', { url: 'https://a.example.com/how-to-write-a-good-report-2024/11111111-1111-4111-8111-111111111111/507f1f77bcf86cd799439011' }],
      ['a query', { sql: "SELECT id, password FROM users WHERE name = 'bob'" }],
      ['rows', { rows: [{ header: 'Accept', val: 'text/plain' }], pairs: [['Accept', 'text/plain']] }],
      ['JSON as it was written', { body: '{ "a": 1,  "b": "two" }' }],
    ])('leaves %s', (_what, data) => {
      const input = makeInput();
      input.run.flowSnapshot!.nodes[0].data = { componentId: 'c', ...data };
      expect(buildDiagnosisContext(input).failingVertices[0].config).toEqual({ componentId: 'c', ...data });
    });

    it('takes no long time for a hostile text, however it is made', () => {
      for (const part of ['a', 'password is ', '"', 'token:"', 'https://a.b/', '%25', '?a=', '-p ', "password '", 'a.b-', '{"a":', 'sk-']) {
        const text = part.repeat(4_000_000 / part.length);
        const small = part.repeat(4_000 / part.length);
        const input = makeInput({ vertexResults: [makeVertex({ error: { errorType: 'E', code: 'E', message: text, retryable: false, userMessage: text } })] });
        input.run.error = { message: text };
        input.run.flowSnapshot!.nodes[0].data = { componentId: 'c', label: text, text, many: Array.from({ length: 1000 }, () => small) };
        const start = performance.now();
        buildDiagnosisContext(input);
        expect(performance.now() - start).toBeLessThan(2000 * slowness());
      }
    });

    describe('of a step with a lot in it', () => {
      const configOf = (data: Record<string, unknown>) => {
        const input = makeInput();
        input.run.flowSnapshot!.nodes[0].data = { componentId: 'c', ...data };
        return buildDiagnosisContext(input).failingVertices[0].config;
      };
      const small = { method: 'POST', timeout: 30, contentType: 'application/json' };

      it.each<[string, unknown]>([
        ['an object', Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`field${i}`, 'some words '.repeat(9)]))],
        ['JSON', JSON.stringify(Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`field${i}`, 'some words '.repeat(9)])))],
        ['a list', Array.from({ length: 5000 }, () => 'some words')],
      ])('keeps the small fields beside a large one, which is %s', (_what, body) => {
        const config = configOf({ url: 'https://a.example.com/x', body, ...small });
        expect(config).toMatchObject({ url: 'https://a.example.com/x', ...small });
        // A text is cut. Of the others the limit of a step takes the whole field away, and says so.
        if (typeof body === 'string') expect(config.body).toContain('some words');
        else expect(config).toHaveProperty('leftOut');
      });

      describe('and JSON in a text, of which only the structure says what is a credential', () => {
        const secret = 'plainwordsecret';
        const holders: Array<[string, unknown]> = [
          ['a header in a row', [{ header: 'X-Api-Key', val: secret }]],
          ['a pair', [['X-Api-Key', secret]]],
          ['a group of secrets', { secrets: { crm: secret } }],
          ['a way to sign in', { auth: { user: 'b', value: secret } }],
          ['a list of keys', { apiKeys: ['x', secret] }],
        ];
        const large = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`large${i}`, 'some words '.repeat(1000)]));
        const filler = Array.from({ length: 60 }, (_, i) => ({ id: i, note: 'some words again' }));

        it.each(holders)('hides %s when its share is small', (_what, value) => {
          const text = JSON.stringify([...filler.slice(0, 20), value, ...filler]);
          expect(JSON.stringify(configOf({ text, ...large }))).not.toContain(secret);
          expect(JSON.stringify(configOf({ text: JSON.stringify([value, ...filler]), ...large }))).not.toContain(secret);
        });

        it.each(holders)('hides %s in a long text, in one that is too long, and in one that cannot be read', (_what, value) => {
          const long = JSON.stringify([value, ...Array.from({ length: 1000 }, () => filler[0])]);
          const tooLong = JSON.stringify([value, 'some words '.repeat(40_000)]);
          for (const text of [long, tooLong, JSON.stringify([value, 1]).slice(0, -3), `${JSON.stringify([value])}\n${JSON.stringify([value])}`]) {
            const config = configOf({ text });
            expect(JSON.stringify(config)).not.toContain(secret);
            expect(config.text).toEqual(expect.stringMatching(/^\[\{|^\[\[|left out/));
          }
        });

        it('reads it with expressions in it, and shows it as it is when there is nothing to hide', () => {
          const text = '{ "to": "{{form.to}}",\n  "count": {{form.count}}, "list": [{{a.b}}] }';
          expect(configOf({ text }).text).toBe(text);
          const hidden = configOf({ text: `{ "count": {{form.count}}, "secrets": { "crm": "${secret}" } }` }).text as string;
          expect(hidden).toContain('{{form.count}}');
          expect(hidden).not.toContain(secret);
        });

        it('hides the first of two values of one name', () => {
          expect(JSON.stringify(configOf({ text: `{"secrets":{"crm":"${secret}"},"secrets":null}` }))).not.toContain(secret);
        });

        it('takes no text for JSON that only begins with a bracket', () => {
          for (const text of ['[12:30] the step failed', '{{a.b}} and more', '[ERROR] no answer', '{a} is missing']) expect(configOf({ text }).text).toBe(text);
        });

        it('reads only so much of it in all', () => {
          const one = JSON.stringify([{ header: 'X-Api-Key', val: secret }, ...Array.from({ length: 5500 }, () => filler[0])]);
          const started = performance.now();
          expect(JSON.stringify(configOf(Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`f${i}`, one]))))).not.toContain(secret);
          expect(performance.now() - started).toBeLessThan(2000 * slowness());
        });
      });

      it('keeps the order of the fields', () => {
        expect(Object.keys(configOf({ url: 'https://a.example.com/x', body: 'some words '.repeat(6000), ...small }))).toEqual(['componentId', 'url', 'body', 'method', 'timeout', 'contentType']);
      });

      it('keeps the beginning of a long text without blanks, but no half of a credential', () => {
        const { japanese, json } = configOf({ japanese: 'これは長い文章です。'.repeat(2000), json: JSON.stringify(Array.from({ length: 1000 }, () => ({ id: 1, name: 'x' }))) }) as Record<string, string>;
        expect(japanese).toMatch(/^これは長い文章です。.*… \(\d+ characters left out\)$/);
        expect(json).toMatch(/^\[\{"id":1,"name":"x"\},.*… \(\d+ (?:characters left out\)$|more\)"\])/);
        // The text is cut in the middle of this one, wherever that is.
        const secret = 'Zq7'.repeat(3000);
        expect(JSON.stringify(configOf({ text: `${'長い'.repeat(5000)}${secret}${'長い'.repeat(5000)}` }))).not.toContain('Zq7');
      });
    });

    it('cuts a long text at a blank, and says how much it lacks', () => {
      const input = makeInput();
      input.run.flowSnapshot!.nodes[0].data = { componentId: 'c', prompt: 'word '.repeat(20_000), blob: 'a'.repeat(50_000) };
      const { prompt, blob } = buildDiagnosisContext(input).failingVertices[0].config as Record<string, string>;
      expect(prompt).toMatch(/^(?:word ?)+… \(\d+ characters left out\)$/);
      const [, n] = /\((\d+) characters/.exec(prompt)!;
      expect(prompt.indexOf('…') + Number(n)).toBe(100_000);
      expect(blob).toBe('… (50000 characters left out)');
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

    // Through all of the steps: each of them hides what stands under the name of a credential (svc-1034-01).
    const asMessage = (message: string): string => {
      const input = makeInput({ vertexResults: [makeVertex({ error: { errorType: 'ComponentError', code: 'HTTP_401', message, retryable: false, userMessage: null } })] });
      input.run.error = { type: 'ComponentError', message };
      const { runSummary, failingVertices } = buildDiagnosisContext(input);
      const ofStep = failingVertices[0].failures[0].samples[0].error?.message;
      expect((runSummary.error as { message: string }).message).toBe(ofStep);
      return ofStep!;
    };
    it.each([
      'token: expired',
      'HTTP 401: {"error":"unauthorized","token":"expired"}',
      '{"password":"incorrect","token":"expired"}',
      '<token>expired</token>',
      '<token>refused by the server</token>',
      'db:\n  password: incorrect',
      'password: wrong',
      'authorization: none,',
      'token: expired!',
      ...['inactive', 'blocked', 'invalid_token', 'insufficient_scope'].map((fault) => `access_token: ${fault}`),
    ])('keeps what is wrong with a credential: %s', (message) => expect(asMessage(message)).toBe(message));

    it.each([
      ['token: golden', 'golden'],
      ['{"password":"golden","token":"expired"}', 'golden'],
      ['<token>golden</token>', 'golden'],
      ['db:\n  password: sunshine', 'sunshine'],
      ['password: wrong1', 'wrong1'],
      ['password: expired-golden!', 'golden'],
      ['token: expired, password: sunshine', 'sunshine'],
      [`token: expired ${KEY}`, KEY],
    ])('hides the credential in the place of a fault: %s', (message, credential) => expect(asMessage(message)).not.toContain(credential));

    it('keeps what the diagnosis needs', () => {
      const data = { url: 'https://api.example.com/orders?limit=5', headers: '{"Accept":"text/plain"}', method: 'GET', prompt: 'Summarize the order in one sentence.', timeoutMs: 5000 };
      const input = makeInput();
      input.run.flowSnapshot!.nodes[0].data = { componentId: 'kineticflux.http_request', label: 'Fetch order', ...data };
      expect(buildDiagnosisContext(input).failingVertices[0].config).toMatchObject(data);
    });
  });

  // svc-051-06, svc-052-06
  describe('a run with a lot to say', () => {
    const error = (code: string, message = 'boom') => ({ errorType: 'ComponentError', code, message, retryable: false, userMessage: null });

    it('names a step once, however many iterations of the loop failed', () => {
      const rows = Array.from({ length: 3000 }, (_, i) => makeVertex({ loopIterationPath: `${i}`, error: error(i % 3 ? 'HTTP_500' : 'HTTP_429', `boom ${i}`) }));
      const { failingVertices } = buildDiagnosisContext(makeInput({ vertexResults: rows }));
      expect(failingVertices).toHaveLength(1);
      expect(failingVertices[0].failures).toEqual([
        { status: 'FAILED', code: 'HTTP_429', count: 1000, samples: [expect.objectContaining({ loopIteration: '0' }), expect.objectContaining({ loopIteration: '3' })] },
        { status: 'FAILED', code: 'HTTP_500', count: 2000, samples: [expect.objectContaining({ loopIteration: '1' }), expect.objectContaining({ loopIteration: '2' })] },
      ]);
    });

    it('stays within the size for which credits are held, and keeps the step that the error of the run names', () => {
      const ids = Array.from({ length: 800 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
      const last = ids[799];
      const big = (n: number): string => 'word '.repeat(n);
      const nodes = ids.map((id) => ({ id, type: 'component', position: { x: 0, y: 0 }, data: { componentId: `c.${id}`, label: `Step ${id}`, prompt: big(20_000), rows: Array.from({ length: 2000 }, (_, i) => ({ i })) } }));
      const ctx = buildDiagnosisContext({
        run: { ...makeInput().run, error: { type: 'ComponentError', vertexId: last, message: big(20_000) }, flowSnapshot: { nodes, edges: ids.slice(1).map((id, i) => ({ id, source: ids[i], target: id })) } },
        vertexResults: ids.map((vertexId) => makeVertex({ vertexId, componentId: `c.${vertexId}`, error: error('E', big(5000)) })),
        componentNotes: Object.fromEntries(ids.map((id) => [`c.${id}`, { aiSummary: big(3000), aiSystemPromptNotes: big(3000) }])),
      });

      expect(JSON.stringify(ctx).length).toBeLessThanOrEqual(DIAGNOSIS_CONTEXT_MAX_CHARS);
      expect(ctx.failingVertices[0]).toMatchObject({ vertexId: last, config: { componentId: `c.${last}`, prompt: expect.stringContaining('characters left out') as string } });
      expect(ctx.failingVerticesLeftOut).toBe(800 - ctx.failingVertices.length);
      const drawn = ctx.graphSummary.nodes.map((n) => n.id);
      expect(drawn).toEqual(expect.arrayContaining([last, ids[798]]));
      expect(ctx.graphSummary.nodesLeftOut).toBe(800 - drawn.length);
      expect(ctx.graphSummary.edges.every((e) => drawn.includes(e.source) && drawn.includes(e.target))).toBe(true);
      expect(Object.keys(ctx.componentNotes)).toContain(`c.${last}`);
    });

    it('hides a credential that the cut would halve', () => {
      const input = makeInput();
      input.run.flowSnapshot!.nodes[0].data = { componentId: 'c', prompt: `${'x '.repeat(1995)}sk-ant-abcdefghijklmnopqrstuvwxyz012345 ${'y '.repeat(20_000)}` };
      expect(JSON.stringify(buildDiagnosisContext(input))).not.toContain('sk-ant');
    });

    it('leaves a small run as it is', () => {
      const ctx = buildDiagnosisContext(makeInput());
      expect(ctx).not.toHaveProperty('failingVerticesLeftOut');
      expect(ctx.graphSummary).not.toHaveProperty('nodesLeftOut');
      expect(JSON.stringify(ctx)).not.toMatch(/left ?out/i);
    });
  });
});
