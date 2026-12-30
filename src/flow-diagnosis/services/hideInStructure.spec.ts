import { hideInStructure } from './hideInStructure.js';
import { hiderForModel } from './strictHide.js';
import { slowness } from '../../../test/helpers/cpuSeconds.js';

/** svc-1019-01 */
describe('credentials that only the structure of a text gives away', () => {
  const SECRET = 'plainwordsecret';
  const hidden = (text: string): string => hiderForModel().hide(text);
  const holders: Record<string, unknown> = {
    'a header in a row': [{ header: 'X-Api-Key', val: SECRET }],
    'a value before its name': { rows: [{ value: { a: [SECRET] }, key: 'X-Api-Key' }] },
    'a pair': [['X-Api-Key', SECRET]],
    'an argument of a command': ['mysql', '--password', SECRET],
    'a group of secrets': { secrets: { crm: SECRET } },
    'a way to sign in': { auth: { user: 'b', value: SECRET } },
    'a list of keys': { apiKeys: ['x', SECRET] },
    'a name': { apiKey: SECRET },
  };
  const inText = (text: string, times: number): string => (times === 0 ? text : inText(JSON.stringify({ inner: text }), times - 1));

  it.each<[string, (json: string) => string]>([
    ['as it is', (t) => t],
    ['with blanks', (t) => JSON.stringify(JSON.parse(t), null, 2)],
    ['behind a number', (t) => `[1, ${t}`],
    ['behind a null, broken', (t) => `[null, ${t},]`],
    ['in the message of a step', (t) => `Component 'http' at vertex 'v1' threw: HTTP 400 ${t}`],
    ['before a sentence', (t) => `${t} is what "we" don't send`],
    ['in a fence', (t) => `Use:\n\`\`\`json\n${t}\n\`\`\``],
    ['in an event', (t) => `event: x\ndata: ${t}\n\n`],
    ['in a command', (t) => `curl -d '${t}' https://a.example.com`],
    ['in a command with double quotes', (t) => `curl -d ${JSON.stringify(t)} https://a.example.com`],
    ['in code', (t) => `const body = ${t};`],
    ['behind a comment', (t) => `// it's a "note"\n${t}`],
    ['with comments in it', (t) => t.replace(/^(.)/, '$1 // the "first\n').replace(':', ': /* x */ ')],
    ['with a comment that is an address', (t) => `{"url": //cdn.example.com/x, "x":${t}}`],
    ['behind an address without quotes', (t) => `{u:https://a.example.com/x,"x":${t}}`],
    ['with single quotes', (t) => t.replaceAll('"', "'")],
    ['as Python writes bytes', (t) => t.replace(/"([^"]*)"/g, "b'$1'")],
    ['with backticks', (t) => t.replaceAll('"', '`')],
    ['with names without quotes', (t) => t.replace(/"(\w+)":/g, '$1:')],
    ['as Ruby writes it', (t) => t.replaceAll('":', '"=>')],
    ['as a JSON string', (t) => JSON.stringify(t)],
    ['as a JSON string, twice', (t) => JSON.stringify(JSON.stringify(t))],
    ['in six texts', (t) => inText(t, 6)],
    ['in a text, with its quotes as codes', (t) => `{"inner":"${t.replaceAll('"', '\\u0022')}"}`],
    ['with letters as codes', (t) => t.replace('X-Api', '\\u0058-Api').replace('"secrets', '"\\u0073ecrets').replace('"auth', '"\\u0061uth').replace('"apiKey', '"\\u0061piKey').replace('--p', '--\\u0070')],
    ['with brackets as codes', (t) => `"${t.replace(/["[\]{}:,]/g, (c) => `\\u00${c.charCodeAt(0).toString(16)}`)}"`],
    ['beside an expression', (t) => `{"n":{{form.n}},"to":"{{ a["b"] | default("c") }}","x":${t}}`],
    ['beside an expression that is not closed', (t) => `{"n":{{form.n,"x":${t}}`],
    ['beside a text with quotes that are not escaped', (t) => `{"n":"he said "yes", then left","x":${t}}`],
    ['without a comma', (t) => `{"a":"b" "x":${t}}`],
    ['twice', (t) => `${t}\n${t}`],
    ['without its last bracket', (t) => t.slice(0, -1)],
    ['behind an interval', (t) => `it is in [0, 5) and ${t}`],
    ['with a comment right behind the colon', (t) => t.replace(':', ':/* "a", */')],
    ['with comments as in YAML', (t) => t.replace(/([:,])/, "$1 # note, it's\n").replace(/^(.)/, '$1\n# the first "\n')],
    [
      'with the marks of another keyboard',
      (t) =>
        t
          .replaceAll(':', '：')
          .replaceAll(',', '，')
          .replace(/"([^"]*)"/g, '“$1”'),
    ],
    ['encoded for an address', (t) => `payload=${encodeURIComponent(t)}`],
  ])('are hidden in JSON %s', (_what, form) => {
    for (const [what, value] of Object.entries(holders)) expect([what, hidden(form(JSON.stringify(value)))]).toEqual([what, expect.not.stringContaining(SECRET)]);
  });

  describe('in XML, YAML and forms (svc-1022-01)', () => {
    const texts: Record<string, string> = {
      'an element': `<password>${SECRET}</password>`,
      'an element in others': `<Request><Id>7</Id><ApiKey>${SECRET}</ApiKey></Request>`,
      'an element with a prefix and attributes': `<w:Password Type="Text">${SECRET}</w:Password>`,
      'an attribute': `<add key="ApiKey" value="${SECRET}" />`,
      'an attribute before its name': `<add value="${SECRET}" key="ApiKey" />`,
      'lines below a name': `secrets:\n  crm: ${SECRET}\n  port: 80\nregion: eu`,
      'a list below a name': `api_keys:\n- ${SECRET}\n- "${SECRET}"\nregion: eu`,
      'deeper lines below a name': `secrets:\n  # both\n  crm:\n    prod:\n      - ${SECRET}\n\n    test: ${SECRET}\nregion: eu`,
      'a row': `env:\n  - name: API_KEY\n    value: ${SECRET}\n  - name: REGION\n    value: eu`,
      'a row, its value first': `env:\n  - value: ${SECRET}\n    name: API_KEY\n  - name: REGION\n    value: eu`,
      'a row that is the first line': `- name: API_KEY\n  value: ${SECRET}\n- name: REGION\n  value: eu`,
      'a row with a text of lines': `- name: API_KEY\n  value: |\n    ${SECRET}\n- name: REGION\n  value: eu`,
      'a text of lines': `password: |\n  ${SECRET}\n  a: ${SECRET}\nregion: eu`,
      'a part of a form': `--b\nContent-Disposition: form-data; name="password"\nContent-Type: text/plain\n\n${SECRET}\n--b\nContent-Disposition: form-data; name="region"\n\nregion: eu\n--b--`,
      'an element in one that is named': `<Password><Value>${SECRET}</Value></Password>`,
      'an element in several that are named': `<w:Secrets><Password><a/><Value>\n ${SECRET} </Value></Password><Other>${SECRET}</Other></w:Secrets><r>region: eu</r>`,
      'a word on the first line below a name': `db:\n  password: ${SECRET}\n  port: 5\nregion: eu`,
      'a word below a name and other text': `Hello\ndb:\n  password: ${SECRET}\n  port: 5`,
      'a word with a type': `db:\n  password: !!str ${SECRET}\n  port: 5`,
      'a word with an anchor': `password: &pw ${SECRET}\nregion: eu`,
      'a word with an anchor and a type below a name': `secrets:\n  crm: &pw !!str ${SECRET}\nregion: eu`,
      'a row with a value from elsewhere': `- name: API_KEY\n  valueFrom:\n    literal: ${SECRET}\n- name: REGION\n  value: eu`,
      'a row with a literal': `- name: API_KEY\n  literal: ${SECRET}\n- name: REGION\n  value: eu`,
      'a list in a form': `passwords[0]=${SECRET}`,
      'a group in a form': `secrets[crm]=${SECRET}&x=1`,
      'a list in a group in a form': `auth[password][]=${SECRET}`,
      'a value in a form': `password[value]=${SECRET}`,
      'a deeper field of a form': `user[auth][password]=${SECRET}`,
      'a row in a form': `headers[0][name]=Authorization&headers[0][value]=${SECRET}&headers[1][name]=x&headers[1][value]=y`,
      'a row in a form, encoded, its value first': `headers%5B0%5D%5Bvalue%5D=${SECRET}&headers%5B0%5D%5Bname%5D=X-Api%2DKey`,
      'a field with blanks around its sign': `auth[password] = ${SECRET}`,
      'an array of PHP': `Array\n(\n    [password] => ${SECRET}\n    [note] => region: eu\n)`,
      'a file of a form that has its name last': `--b\nContent-Disposition: form-data; filename="a.txt"; name="password"\n\n${SECRET}\n--b--`,
      'a part of a form with blanks around its sign': `--b\nContent-Disposition: form-data; name = "password"\n\n${SECRET}\n--b--`,
      'a field of a form': `auth[password]=${SECRET}`,
      'a field of a form, encoded': `auth%5Bpassword%5D=${SECRET}&items%5B0%5D=1`,
      'a field of a form behind others': `a=1&auth[password]=${SECRET}`,
    };
    it.each<[string, (text: string) => string]>([
      ['as it is', (t) => t],
      ['in the message of a step', (t) => `Component 'http' at vertex 'v1' threw: HTTP 400 ${t}`],
      ['in JSON', (t) => JSON.stringify({ status: 400, body: t, next: 'region: us' })],
      ['in JSON with line breaks', (t) => JSON.stringify({ status: 400, body: t }, null, 2)],
      ['in JSON in a text of JSON', (t) => JSON.stringify({ response: JSON.stringify({ body: t }) })],
      ['in JSON in the message of a step', (t) => `Component 'http' at vertex 'v1' threw: HTTP 400 ${JSON.stringify({ body: t })}`],
      ['with the line ends of Windows', (t) => t.replaceAll('\n', '\r\n')],
      ['in XML', (t) => `<Body>${t.replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')}</Body>`],
    ])('are hidden %s', (_what, form) => {
      for (const [what, text] of Object.entries(texts)) {
        const shown = hidden(form(text));
        expect([what, shown]).toEqual([what, expect.not.stringContaining(SECRET)]);
        if (text.includes('region')) expect([what, shown]).toEqual([what, expect.stringContaining('region: eu')]);
        if (text.includes('REGION')) expect([what, shown]).toEqual([what, expect.stringMatching(/REGION[^]*value: eu/)]);
      }
    });

    it('are hidden when their name or their end is behind the cut', () => {
      const pad = `${'some words '.repeat(1089)}\n`;
      for (const text of [`<add value="${SECRET}" key="${'x'.repeat(20)} ApiKey" />`, `- value: ${SECRET}\n  name: API_KEY`, `<password>${SECRET} ${'and more '.repeat(20)}</password>`]) {
        const cut = hidden(pad + text);
        expect(cut).toMatch(/characters left out/);
        expect(cut).not.toContain(SECRET);
      }
    });

    it('are hidden when only their name is behind the cut', () => {
      const text = `${'some words '.repeat(1050)}\n- value: ${SECRET}\n  note: ${'more words '.repeat(100)}\n  name: `;
      expect(hidden(`${text}API_KEY`)).toMatch(/- value: \[REDACTED\]\n {2}note: more words [^]*characters left out/);
      // What is hidden behind the cut is not shown there.
      expect(hidden(`${text}REGION\n  password: abc\n`).split('…')[0]).not.toContain('[REDACTED]');
      expect(hidden(`${text}REGION`)).toContain(`- value: ${SECRET}\n`);
    });

    it.each([
      // What is in quotation marks, brackets or blocks is hidden as a whole, and nothing beside it.
      ['secrets:\n  # the first one\n  crm: abcdef # of the shop\n  # done\nx: 1', 'secrets:\n  # the first one\n  crm: [REDACTED] # of the shop\n  # done\nx: 1'],
      ['secrets:\n  - abcdef # of the shop', 'secrets:\n  - [REDACTED] # of the shop'],
      ['secrets: |\n  # abc\n  type: basic\nx: 1', 'secrets: |\n  [REDACTED]\n  [REDACTED]\nx: 1'],
      ['<passwords><list name="Region">x-1</list></passwords>', '<passwords><list name="Region">[REDACTED]</list></passwords>'],
      ['[secrets] => Array\n(\n  [note] => abc\n)', '[secrets] => Array\n(\n  [note] => abc\n)'],
      ['db:\n  password: was changed last week by Ann', 'db:\n  password: was changed last week by Ann'],
      ['auth[type]=basic&auth[password]={{form.password}}&token[id]=17', 'auth[type]=basic&auth[password]={{form.password}}&token[id]=17'],
      ['--b\nContent-Disposition: form-data; name="tokens"\n\nbasic\n--b--', '--b\nContent-Disposition: form-data; name="tokens"\n\nbasic\n--b--'],
      ['<entry><key>Region</key><value>eu-west</value></entry>', '<entry><key>Region</key><value>eu-west</value></entry>'],
      ['apikey:\n  key: Region-1 of 2', 'apikey:\n  key: [REDACTED]'],
    ])('hide no more and no less: %j', (text, shown) => expect(hidden(text)).toBe(shown));

    it('are not looked for at the end of a line that is no entry', () => {
      const line = 'x'.repeat(5000);
      expect(hidden(`${line} secrets:\n  abcdefg`)).toBe(`${line} secrets:\n  abcdefg`);
      expect(hidden('x secrets:\n  abcdefg')).toBe('x secrets:\n  [REDACTED]');
    });

    it.each([
      '<title>Not found</title><p class="x">No such page</p>',
      '<property name="region">eu-west</property>',
      // Why it was refused is the cause itself (svc-1034-01).
      'token: expired',
      'password: incorrect',
      '{"password":"incorrect","token":"expired"}',
      'authorization: none,',
      'max_tokens: 1024,',
      'client.create(max_tokens=1024, authorization=none, token: revoked);',
      '<auth><message>refused by the server</message></auth>',
      '<auth><message>Token expired.</message><code>17</code></auth>',
      '<token>expired</token>',
      '<token>refused by the server</token>',
      'region: eu\nservice:\n  name: crm\n  replicas: 3\nitems:\n- first\n- second',
      '- name: REGION\n  value: eu-west',
      'items[0]=1&filter[status]=open',
      'Error: Invalid token:\n    at parse (/app/dist/x.js:10:5)\n    at async run (/app/dist/y.js:1:2)',
      'auth:\n  type: basic',
      'Error: Invalid token:\n    at new Promise (<anonymous>)\n    at Array.map (<anonymous>)\n    at async Promise.all (index 0)\n    at <anonymous>',
      'Invalid token:\n  File "app.py", line 3, in run\n  File "/a/b.py", line 14, in <module>',
      'Missing access token:\n  POST https://a.example.com/x\n  status 401',
      'Missing access token:\n  GET /v1/items\n  HTTP/1.1 401 Unauthorized',
      'password:\n    - is too short',
      'password:\n    - must be at least 8 characters\n    - must contain a number and one symbol.',
      'Use a Bearer <token> and not <b>this</b> one',
      '{"path":"C:\\\\new\\\\table","note":"a \\"b\\"\\nregion: eu"}',
    ])('leave the others as they are: %s', (text) => expect(hidden(text)).toBe(text));

    // These may be the credential, though they are words or numbers as well (svc-1034-01).
    it.each([
      ['password: golden,', 'golden'],
      ['password: 1024,', '1024'],
      ['db:\n  password: sunshine', 'sunshine'],
      ['<password>golden</password>', 'golden'],
      ['<password>expired golden</password>', 'golden'],
      ['<auth><value>golden</value></auth>', 'golden'],
      ['<auth><message>golden</message></auth>', 'golden'],
      ['<auth><message>refused golden99</message></auth>', 'golden99'],
      ['<password><message>golden horse refused</message></password>', 'golden'],
      ['token: expired-golden,', 'golden'],
      // Such words only, but none of a fault
      ['<auth><message>login with the new key</message></auth>', 'login'],
      ['<token>login with the new key</token>', 'login'],
    ])('are hidden in %s', (text, credential) => expect(hidden(text)).not.toContain(credential));
  });

  it('are hidden when one mark is missing or one too many', () => {
    for (const value of Object.values({ ...holders, 'a value before its name': [{ value: SECRET, key: 'X-Api-Key' }] })) {
      const text = JSON.stringify(value);
      for (const { index: at } of text.matchAll(/[^\w-]/g)) {
        const forms = ['', ...'"\'{}[],:=\\ \n'].map((mark) => text.slice(0, at) + (mark && mark + text[at]) + text.slice(at + 1));
        for (const form of forms) expect([form, hidden(form)]).toEqual([form, expect.not.stringContaining(SECRET)]);
      }
    }
  });

  it('are hidden where the text has no beginning, or a name stands before its container', () => {
    for (const text of [`"header":"X-Api-Key","val":"${SECRET}"}]`, `"crm":1},"apiKeys":["x","${SECRET}"]`, `"X-Api-Key","${SECRET}"]]`, `","--password","${SECRET}`, `secrets = { crm: "${SECRET}" }`, `"secrets" => ["${SECRET}"]`])
      expect([text, hidden(text)]).toEqual([text, expect.not.stringContaining(SECRET)]);
  });

  it('are hidden where the text begins within its first text (svc-1019-02)', () => {
    for (const text of [`X-Api-Key","val":"${SECRET}"}]`, `Api-Key","${SECRET}"]]`, `--password","${SECRET}"]`, `${SECRET}","key":"X-Api-Key"}]`, `secret","key":"X-Api-Key","val":"${SECRET}`, `X-Api-Key\\",\\"val\\":\\"${SECRET}\\"}]"}`])
      expect([text, hidden(text)]).toEqual([text, expect.not.stringContaining(SECRET)]);
    for (const text of [`Status","value":"open","n":1}`, `open","id","closed"]`, `The customer said "no", "maybe" and "later".`]) expect(hidden(text)).toBe(text);
  });

  it('are hidden behind a row that was closed before its value (svc-1019-02)', () => {
    for (const value of [`"${SECRET}"`, `["${SECRET}"]`, `{"a":"${SECRET}"}`]) {
      const text = `[{"key":"X-Api-Key"},"val":${value}}]`;
      expect([text, hidden(text)]).toEqual([text, expect.not.stringContaining(SECRET)]);
    }
  });

  it('are hidden behind a name of any length (svc-1019-02)', () => {
    for (const name of [`${'abc_'.repeat(200)}secrets`, `${'abc.'.repeat(80)}secrets`])
      for (const text of [`{"${name}":{"crm":"${SECRET}"}}`, `{"${name}":["${SECRET}"]}`, `{"${name}":"${SECRET}"}`]) expect([text, hidden(text)]).toEqual([text, expect.not.stringContaining(SECRET)]);
  });

  it('are hidden on both sides of an address without quotes, which is no comment', () => {
    for (const text of [`{"val":"${SECRET}","u":https://a.example.com/x,"key":"X-Api-Key"}`, `{"key":"X-Api-Key","u":https://a.example.com/x,"val":"${SECRET}"}`]) expect([text, hidden(text)]).toEqual([text, expect.not.stringContaining(SECRET)]);
  });

  it('are hidden when they are too deep to be looked at', () => {
    const deep = (n: number): string => inText(JSON.stringify(holders['a header in a row']), n);
    for (const text of [deep(11), deep(14), `${'['.repeat(98)}{"val":"${SECRET}","key":"X-Api-Key"}`, `${'['.repeat(150)}{"val":"${SECRET}","key":"X-Api-Key"}`]) expect(hideInStructure(text, text.length, { left: 0 })).not.toContain(SECRET);
    const harmless = `${'['.repeat(99)}{"val":"abc"}`;
    expect(hideInStructure(harmless, harmless.length, { left: 0 })).toBe(harmless);
    expect(hideInStructure(`[${harmless}`, harmless.length + 1, { left: 0 })).not.toContain('abc');
  });

  it('are hidden to the end when that is behind the cut', () => {
    const names = Array.from({ length: 1000 }, (_, i) => `plainword${i}secret`);
    for (const value of [{ secrets: Object.fromEntries(names.map((name, i) => [`crm${i}`, name])) }, { apiKeys: names }, [{ value: names, key: 'X-Api-Key' }], { note: 'some words '.repeat(1050), apiKeys: names }])
      expect(hidden(JSON.stringify(value))).not.toMatch(/plainword\d/);
  });

  it('are hidden in a text of an expression, but not its index', () => {
    expect(hidden(`{"apiKey": {{ x || "${SECRET}" }}, "token": "{{ steps["a b"].token }}"}`)).toBe('{"apiKey": "[REDACTED]", "token": "{{ steps["a b"].token }}"}');
    expect(hiderForModel().hide({ pwd: `{{ "${SECRET}" }}` })).toEqual({});
  });

  it('are hidden in the words of a text in a text', () => {
    expect(hidden('{"a":"HOST=db\\npwd=plainword1\\nX=1","b":"the password is \\"plainword1\\""}')).not.toContain('plainword1');
  });

  it('leave every other character as it was written', () => {
    expect(hidden(`{ "id": 12345678901234567890,\t"a": 1.0, "a": "caf\\u00e9", "secrets": { "crm": "${SECRET}" }, "z": [ 1,2 ] } // sent`)).toBe(
      '{ "id": 12345678901234567890,\t"a": 1.0, "a": "caf\\u00e9", "secrets": "[REDACTED]", "z": [ 1,2 ] } // sent',
    );
    const row = JSON.stringify({ inner: JSON.stringify([{ header: 'X-Api-Key', val: SECRET, n: 1 }]) });
    expect(hidden(row)).toBe(row.replace(SECRET, '[REDACTED]'));
  });

  it.each([
    '{"to":"{{ x | default("a") }}","n":1}',
    '{"a":"b"{{#if x}},"c":1{{/if}}}',
    '{"index":{"_index":"a"}}\n{"name":"x"}',
    '[12:30] the step failed',
    "[ERROR] no answer (it's down)",
    '["Hello"](https://a.example.com/x) is a link',
    '{ user(id: 1) { name } }',
    '{"error":{"code":429,"message":"You exceeded your quota","details":[{"@type":"x","value":"50","links":[{"descr',
    '{"rows":[{"header":"Accept","val":"text/plain"}],"auth":{"type":"basic"},"maxTokens":123456789,"token":null}',
    'Body: [["Accept","text/plain"],["X-Id",7]], sent {"text":"a","data":{"x":1}',
  ])('are not seen where there are none: %s', (text) => expect(hidden(text)).toBe(text));

  it('are found in any mix of texts, containers and quotes, and nothing else is', () => {
    let seed = 7;
    const random = (n: number): number => (seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff) % n;
    const pick = <T>(of: T[]): T => of[random(of.length)];
    const plain = (depth: number): unknown => {
      const kind = depth > 0 ? random(3) : 0;
      if (kind === 0) return pick<unknown>([1, null, true, 'word', "it's", 'say "hi", you', 'a, b: c', '{x', ']', '{{a.b}}', '{{ x | default("a") }}', 'https://a.b/c?d=e', 'line\nnext', 'C:\\dir\\n', '', '// no', '/* x', "'"]);
      if (kind === 1) return Array.from({ length: random(4) }, () => plain(depth - 1));
      return Object.fromEntries(Array.from({ length: random(4) }, (_, i) => [`${pick(['a', 'id', 'to', 'x y', 'list'])}${i}`, plain(depth - 1)]));
    };
    const around = (inner: unknown, depth: number): unknown => {
      if (depth === 0) return inner;
      const next = random(4) === 0 ? JSON.stringify(inner) : inner;
      return around(random(2) ? [plain(2), next, plain(2)] : { p: plain(2), q: next, r: plain(2) }, depth - 1);
    };
    for (let i = 0; i < 4000; i++) {
      const harmless = JSON.stringify(plain(5));
      expect(hideInStructure(harmless, harmless.length, { left: 0 })).toBe(harmless);
      const text = JSON.stringify(around(pick(Object.values(holders)), random(5)));
      expect([text, hideInStructure(text, text.length, { left: 0 })]).toEqual([text, expect.not.stringContaining(SECRET)]);
    }
  });

  it('are found by a name far behind them, and a value is hidden when nobody has looked for its name', () => {
    const row = (length: number, name: string): string => `[{"val":"${SECRET}","pad":"${'some words '.repeat(length / 11)}","header":"${name}"}]`;
    expect(hidden(row(900_000, 'X-Api-Key'))).not.toContain(SECRET);
    expect(hidden(row(900_000, 'Accept'))).toContain(SECRET);
    // The limit for one diagnosis, in which all its texts share.
    expect(hidden(row(1_100_000, 'Accept'))).not.toContain(SECRET);
    const all = hiderForModel().hide(Array.from({ length: 12 }, () => row(100_000, 'Accept')));
    expect(all.map((text) => text.includes(SECRET))).toEqual([...Array.from({ length: 11 }, () => true), false]);
  });

  it('are looked for in a short time, however the text is made', () => {
    for (const part of [
      '{',
      '{{ "a',
      "{{'",
      '["',
      "['",
      '["\'[',
      '{"a":"',
      '/*',
      '[/*',
      '[//',
      '\\',
      '\\\\"',
      '["\\',
      '\\u0022',
      '["a" ',
      '" ',
      '{"val":[',
      '{"val":"x",',
      '}',
      '\\u007b',
      '["{\\"',
      '[${',
      '%7B',
      '<password>',
      '<a b="',
      '&lt;',
      'secrets:\n ',
      '- name: API_KEY\n',
      '- ',
      'a: ',
      '- value: |\n',
      'form-data; name="pwd"\n\n',
      '\\n',
      ' value: x\n',
    ]) {
      const text = part.repeat(2_000_000 / part.length);
      const started = performance.now();
      hiderForModel().hide({ a: text, b: `["${text}`, c: `[{"val":"x", ${text}`, many: Array.from({ length: 100 }, () => part.repeat(1000 / part.length)) });
      expect([part, performance.now() - started < 500 * slowness()]).toEqual([part, true]);
    }
  });
});
