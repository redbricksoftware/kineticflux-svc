import { type FlowNode, InputTypeENUM } from '@kineticflux/shared-dto';
import { cpuSeconds } from '../../../../../test/helpers/cpuSeconds.js';
import { applyBlanking } from '../../../../templates/services/templateBlanking.js';
import { componentInputs, hideSecretsInField, hideSecretsInStep, hideSecretsInValue, holdsSentinel, keepHiddenSecrets, marksWithoutValue } from '../config-secrets.js';

/** svc-955-01, svc-955-02. Every value is made up. `zq7secret` stands for the credential and has no form of its own. */
const MARK = '[REDACTED]';
const input = { name: 'headers', type: InputTypeENUM.STRING };
const shown = (text: string): unknown => hideSecretsInField(input, text).hidden;

describe('a credential in a text that holds names with values', () => {
  const json = String.raw;
  it.each([
    ['a header as JSON', '{"X-Api-Key":"zq7secret"}', `{"X-Api-Key":"${MARK}"}`],
    ['with the scheme', '{"Authorization": "Token zq7secret"}', `{"Authorization": "${MARK}"}`],
    ['the rest to the character', '{\n\t"b" : 1.0,  "id": 12345678901234567890, "password" :"zq7secret","c":"\\u00e9\\/"\n}\n', `{\n\t"b" : 1.0,  "id": 12345678901234567890, "password" :"${MARK}","c":"\\u00e9\\/"\n}\n`],
    ['a number', '{"pin":4,"password":123456}', `{"pin":4,"password":"${MARK}"}`],
    ['a name twice', '{"token":"zq7secret","token":"zq7secret"}', `{"token":"${MARK}","token":"${MARK}"}`],
    ['rows', '[{"key":"X-Api-Key","value":"zq7secret"},{"key":"Accept","value":"text/html"}]', `[{"key":"X-Api-Key","value":"${MARK}"},{"key":"Accept","value":"text/html"}]`],
    ['JSON in JSON', json`{"a":"x","body":"{\"password\":\"zq7secret\",\"n\":1}"}`, json`{"a":"x","body":"{\"password\":\"[REDACTED]\",\"n\":1}"}`],
    ['several, one per line', '{"token":"zq7secret"}\n{"a":1}\n', `{"token":"${MARK}"}\n{"a":1}\n`],
    ['a byte order mark', '\uFEFF{"token":"zq7secret"}', `\uFEFF{"token":"${MARK}"}`],
    ['an expression as a value', '{"n": {{ steps.a.n }}, "token": "zq7secret", "k": {{x}}{{y}}}', `{"n": {{ steps.a.n }}, "token": "${MARK}", "k": {{x}}{{y}}}`],
    ['an expression with quotes in a string', '{"n":"{{ a["b"] }}","token":"zq7secret"}', `{"n":"{{ a["b"] }}","token":"${MARK}"}`],
    ['no quotes', '{"token": zq7secret, "n": 1}', `{"token": "${MARK}", "n": 1}`],
    ['cut off', '{"n":1,"token":"zq7sec', `{"n":1,"token":"${MARK}`],
    ['single quotes', "{'X-Api-Key': 'zq7secret', 'n': 1}", `{'X-Api-Key': '${MARK}', 'n': 1}`],
    ['JSON after a word', 'got: {"token":"zq7secret","n":1}', `got: {"token":"${MARK}","n":1}`],
    ['JSON in quotes', json`body="{\"token\":\"zq7secret\"}" n=1`, json`body="{\"token\":\"[REDACTED]\"}" n=1`],
    ['headers as lines', 'Accept: text/html\r\nX-Api-Key: zq7secret\r\nAuthorization: Token abcdef\r\nHost: x', `Accept: text/html\r\nX-Api-Key: ${MARK}\r\nAuthorization: ${MARK}\r\nHost: x`],
    ['one header', 'Authorization: Token abcdef', `Authorization: ${MARK}`],
    ['a form body', 'a=b&token=c&d=e', `a=b&token=${MARK}&d=e`],
    ['one field of a form', 'token=c', `token=${MARK}`],
    ['a form with brackets', 'user[name]=x&user[password]=hunter&user%5Bpassword%5D=hunter', `user[name]=x&user[password]=${MARK}&user%5Bpassword%5D=${MARK}`],
    ['the query of a URL', 'https://x.example/a?n=1&access_token=c&z=2', `https://x.example/a?n=1&access_token=${MARK}&z=2`],
    [
      'a command',
      `curl -X POST -H 'X-Api-Key: zq7secret' -H "Authorization: Token abc" -u me:pw https://x.example -d '{"password":"zq7secret","n":1}'`,
      `curl -X POST -H 'X-Api-Key: ${MARK}' -H "Authorization: ${MARK}" -u me:${MARK} https://x.example -d '{"password":"${MARK}","n":1}'`,
    ],
    ['an expression before the text', '{{base}}/a?access_token=c', `{{base}}/a?access_token=${MARK}`],
    ['a file of variables', 'HOST=x\nAPI_TOKEN=abcdef\nn=1', `HOST=x\nAPI_TOKEN=${MARK}\nn=1`],
    ['a program', 'const apiKey = "zq7secret"; go(apiKey);', `const apiKey = "${MARK}"; go(apiKey);`],
    ['a sentence with one', 'refused: Authorization: Token zq7secret is unknown, token=zq7secret too', `refused: Authorization: ${MARK} is unknown, token=${MARK} too`],
    // svc-968-03
    ['a file with blanks around the sign', 'API_KEY = abcdef\nHOST = db1\npassword   =   zq7secret\nDB_PASSWORD      = abc.def-1 # note', `API_KEY = ${MARK}\nHOST = db1\npassword   =   ${MARK}\nDB_PASSWORD      = ${MARK} # note`],
    ['XML', '<a><user>ann</user><password>hunter</password><n>1</n></a>', `<a><user>ann</user><password>${MARK}</password><n>1</n></a>`],
    ['XML with a namespace, attributes and several words', '<w:Password Type="x#Text">my own words</w:Password>', `<w:Password Type="x#Text">${MARK}</w:Password>`],
    ['XML with a section', '<ApiKey><![CDATA[a<b]]></ApiKey>', `<ApiKey><![CDATA[${MARK}]]></ApiKey>`],
    ['XML that was cut off', '<a><password>hunt', `<a><password>${MARK}`],
    ['an attribute', '<db user="ann" password="hunter"/>', `<db user="ann" password="${MARK}"/>`],
    ['a pair of attributes', '<add key="Password" value="hunter"/><add key="Mode" value="fast"/>', `<add key="Password" value="${MARK}"/><add key="Mode" value="fast"/>`],
    ['a pair of elements', '<h>\n <name>X-Api-Key</name>\n <value>hunter</value></h><h><name>Mode</name><value>fast</value></h>', `<h>\n <name>X-Api-Key</name>\n <value>${MARK}</value></h><h><name>Mode</name><value>fast</value></h>`],
    ['cookies as lines', 'Accept: x\nCookie: sid=abc; theme=dark\nSet-Cookie: sid=abc; Path=/', `Accept: x\nCookie: ${MARK}\nSet-Cookie: ${MARK}`],
    ['cookies in JSON', '{"Cookie":"sid=abc; a=b","set-cookie":["sid=abc","a=b"]}', `{"Cookie":"${MARK}","set-cookie":["${MARK}","${MARK}"]}`],
    ['cookies in a row', '[{"key":"Cookie","value":"sid=abc"}]', `[{"key":"Cookie","value":"${MARK}"}]`],
    ['a cookie of a command', "curl -H 'Cookie: sid=abc; a=b' https://x.example", `curl -H 'Cookie: ${MARK}' https://x.example`],
    ['a cookie in a sentence', 'refused with Cookie: sid=abc; a=b\nnext', `refused with Cookie: ${MARK}\nnext`],
    ['rows after a word', 'sent [{"name":"X-Api-Key","value":"hunter"},{"name":"Accept","value":"a/b"}]', `sent [{"name":"X-Api-Key","value":"${MARK}"},{"name":"Accept","value":"a/b"}]`],
    ['rows with the value first', 'sent {"value":"hunter","enabled":true,"key":"X-Api-Key"} {"value":"a","key":"b"}', `sent {"value":"${MARK}","enabled":true,"key":"X-Api-Key"} {"value":"a","key":"b"}`],
    ['rows with an object inside', 'sent {"name":"X-Api-Key","meta":{"name":"n","value":"v"},"value":"hunter"}', `sent {"name":"X-Api-Key","meta":{"name":"n","value":"v"},"value":"${MARK}"}`],
    ['rows that were cut off', '[{"name":"Accept","value":"a"},{"name":"X-Api-Key","value":"hunter"},{"na', `[{"name":"Accept","value":"a"},{"name":"X-Api-Key","value":"${MARK}"},{"na`],
    ['a value that was cut off', '[{"name":"X-Api-Key","value":"hunt', `[{"name":"X-Api-Key","value":"${MARK}`],
    ['a number in a row', 'sent {"name":"password","value": 123456}', `sent {"name":"password","value": ${MARK}}`],
    ['rows in quotes', json`body="[{\"name\":\"X-Api-Key\",\"value\":\"hunter\"}]"`, json`body="[{\"name\":\"X-Api-Key\",\"value\":\"[REDACTED]\"}]"`],
    ['rows of a program', "h = [{'name': 'X-Api-Key', 'value': 'hunter'}]", `h = [{'name': 'X-Api-Key', 'value': '${MARK}'}]`],
    ['rows of YAML', 'env:\n  - name: MODE\n    value: fast\n  - name: API_KEY\n    value: zq7secret\n', `env:\n  - name: MODE\n    value: fast\n  - name: API_KEY\n    value: ${MARK}\n`],
    ['a word after another one', 'password: x1 is wrong', `password: ${MARK} is wrong`],
    ['a token before a word (svc-981-01)', 'refresh_token: Qz7hW3xKp9vR2 expired', `refresh_token: ${MARK} expired`],
    ['a token before a word, between other lines', 'status: 401\nrefresh_token: Qz7hW3xKp9vR2 expired\nhint: ask again', `status: 401\nrefresh_token: ${MARK} expired\nhint: ask again`],
    ['only the word that can be one', 'password: sha256 hash differs in row 14', `password: ${MARK} hash differs in row 14`],
    ['a full-width equals sign (svc-981-03)', 'refresh_token＝Qz7hW3xKp9vR2 expired', `refresh_token＝${MARK} expired`],
    ['a full-width colon', 'refresh_token：Qz7hW3xKp9vR2 expired', `refresh_token：${MARK} expired`],
    // svc-968-09
    ['an invisible character in a name', 'a=b to\u200Bken=zq7\u200Bsecret c', `a=b to\u200Bken=${MARK} c`],
    ['an invisible character in a header', '\uFEFFX-Api\u00AD-Key: zq7 secret\nA: b', `\uFEFFX-Api\u00AD-Key: ${MARK}\nA: b`],
  ])('%s', (_name, text, expected) => {
    expect(shown(text)).toBe(expected);
    expect(hideSecretsInField(input, text).found).toBe(true);
    // The same where no manifest says what it is, and once more over what is hidden already.
    expect(hideSecretsInValue({ body: text })).toEqual({ body: expected });
    expect(hideSecretsInValue(expected)).toBe(expected);
  });

  it.each([
    '{"X-Api-Key":"{{ secrets.key }}","token":"Bearer {{x}}","password":"KF_VAR_pw_1","n":1}',
    '{"nextPageToken":"zq7","issue_key":"AB-1","tokens":5,"key":"a/b.txt"}',
    'token={{ steps.a.token }}&n=1',
    'X-Api-Key: {{ secrets.key }}\nAccept: x',
    '{{ steps.a.token == "zq7secret" ? 1 : 2 }}',
    'const token = input.token; if (token === "") { throw new Error("token: missing") }',
    'const h = { "Authorization": `Bearer ${token}`, "X-Api-Key": `${key}` };',
    'fetch(url, { headers: { Authorization: token, password: input.password } })',
    'def go(token: str, api_key=None):\n    return go(token=token, api_key=api_key)',
    'Never tell the password: it is secret. The token: ask the user.',
    '- Authorization: explain how it works\n- Key: value',
    '[link](https://x.example/a) and [1] {not json}',
    '{"a":',
    `curl -H 'X-Api-Key: $API_KEY' -H "Authorization: Bearer $TOKEN"`,
    '{{steps.a.url}}/list?n=1',
    '{{a}}{{b}}x',
    'Password: required, Passwort: siehe Anlage',
    'https://x.example/list?token=next&page=2',
    'const token = input1.token;\nlet key = read(1);\nconst password = null;',
    'API_KEY = os.environ["API_KEY"]\nTOKEN = settings.token',
    'function f(a: Array<Token>, b: Map<string, Token>) { return a.length < 3; }',
    '<token/> <password></password> <key>name</key><string>x</string>',
    'Cookie: required. We use a cookie: see the page.',
    '{ name: token, value: input.value }',
    'sent {"name":"Accept","value":"a"} {"name":"X-Api-Key"} {"value":"b"}',
    'a\u200Bb=c, \uFEFFtext',
    '',
  ])('leaves %s', (text) => {
    expect(hideSecretsInField(input, text)).toEqual({ hidden: text, found: false });
  });

  it('hides what it cannot look through', () => {
    expect(shown(`${'['.repeat(100)}1${']'.repeat(100)}`)).toBe(MARK);
    expect(shown(`${'{"a":'.repeat(100_000)}`)).toBe(MARK);
    expect(shown(`{"a":"${'x '.repeat(2_100_000)}","token":"zq7secret"}`)).toBe(MARK);
    const long = 'word '.repeat(900_000);
    expect(shown(long)).toBe(long);
    let nested = '{"token":"zq7secret"}';
    for (let i = 0; i < 12; i++) nested = JSON.stringify({ a: nested });
    expect(JSON.stringify(shown(nested))).not.toContain('zq7secret');
  });
});

describe('2 MB of the worst text take less than two seconds', () => {
  const fill = (unit: string): string => unit.repeat(Math.ceil(2_000_000 / unit.length));
  it.each(
    [
      'token:',
      'token=',
      'token: ',
      'token="',
      String.raw`token=\"`,
      '\\',
      '"',
      '{{',
      '{"a":1}',
      '{"token":"x"}',
      '[',
      '{"a":[',
      'a=b&',
      'token=c&',
      'Token: x\n',
      'curl -u a:',
      "'token: ",
      '{"',
      '{ "a": {{',
      'x-key: a b c d ',
      '%5B',
      '\0',
      'Token: a                     ',
      'X-Key: a                     ',
      'A_KEY =                     ',
      'cookie: ',
      'Cookie: a=',
      '<token>',
      '<token>a',
      '<token><![CDATA[',
      '</',
      '<token a ',
      'to\u200Bken=a1 ',
      '{"name":"token"',
      '"value":"',
      'name: ',
      '{"value":1,',
      '\n - ',
      'password: x1 ',
    ].map((unit) => [unit]),
  )('%j', (unit) => {
    for (const text of [fill(unit), `{"a":"${fill(unit)}`]) {
      for (const check of [() => hideSecretsInValue(text), () => holdsSentinel(`${text}${MARK}`)]) {
        expect(cpuSeconds(check, 2)).toBeLessThan(2);
      }
    }
  });
});

describe('a step with such a text', () => {
  const TOOL = 'kineticflux.http_request_tool';
  const manifests = [{ componentId: TOOL, inputs: [input, { name: 'note', type: InputTypeENUM.STRING }] }];
  const step = (headers: unknown, id = 's'): FlowNode => ({ id, type: 'component', position: { x: 0, y: 0 }, data: { componentId: TOOL, headers } });
  const real = '{"X-Api-Key":"zq7secret","Accept":"text/html"}';
  const hidden = `{"X-Api-Key":"${MARK}","Accept":"text/html"}`;
  const stored = { nodes: [step(real)] };
  const saved = (headers: unknown, id?: string) => {
    const kept = keepHiddenSecrets({ nodes: [step(headers, id)] }, stored, manifests);
    return { value: kept.nodes[0].data?.headers, refused: marksWithoutValue(kept, stored, manifests).map((m) => m.inputName) };
  };

  it('is shown without the credential, and keeps it when it is sent back', () => {
    expect(hideSecretsInStep(step(real).data as Record<string, unknown>, componentInputs(manifests)).headers).toBe(hidden);
    expect(saved(hidden)).toEqual({ value: real, refused: [] });
  });

  it('is refused when a changed copy with the mark is saved', () => {
    for (const changed of [hidden.replace('html', 'plain'), `X-Api-Key: ${MARK}`, `a=1&token=${MARK}`, `curl -H 'X-Api-Key: ${MARK}'`]) expect(saved(changed).refused).toEqual(['headers']);
    // A copy of the step.
    expect(saved(hidden, 'copy').refused).toEqual(['headers']);
    expect(saved('{"X-Api-Key":"new1"}')).toEqual({ value: '{"X-Api-Key":"new1"}', refused: [] });
    expect(saved(`Write ${MARK} instead of a name.`).refused).toEqual([]);
  });

  it('the assistant does not write the mark into a flow', () => {
    for (const text of [MARK, hidden, `X-Api-Key: ${MARK}`, JSON.stringify({ body: hidden }), `{"note":"${MARK}"}`]) expect(holdsSentinel({ value: text })).toBe(true);
    for (const text of [`Write ${MARK} instead of a name.`, real, '', null]) expect(holdsSentinel({ value: text })).toBe(false);
  });

  it('is left out of a template, whoever makes it', () => {
    const [blanked] = applyBlanking([{ ...step(real), data: { componentId: TOOL, headers: real, note: '{"Accept":"text/html"}' } }], [], new Map());
    expect(blanked.data).toEqual({ componentId: TOOL, note: '{"Accept":"text/html"}' });
  });
});
