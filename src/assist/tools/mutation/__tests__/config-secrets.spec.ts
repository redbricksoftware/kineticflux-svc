import { createHash } from 'node:crypto';
import { ALL_MANIFESTS } from '../../../../catalog/catalog.js';
import { AssistToolNameENUM, type FlowNode, InputTypeENUM } from '@kineticflux/shared-dto';
import { ConnectorRegistryService } from '../../../../connectors/services/connectorRegistry.service.js';
import type { AssistToolContext } from '../../types.js';
import { addNodeTool } from '../add-node.tool.js';
import { applySetField } from '../apply-set-field.js';
import { runFlowByIdTool } from '../../org/run-flow-by-id.tool.js';
import { runFlowTool } from '../../run/run-flow.tool.js';
import { isSensitiveKey } from '../secret-pattern-detector.js';
import { holdsWrittenCredential, isCredentialName } from '@kineticflux/shared-dto/templates/writtenCredential';
import { componentInputs, describeRunInputs, hideSecretsInField, hideSecretsInStep, hideSecretsInToolArgs, hideSecretsInValue, holdsSentinel } from '../config-secrets.js';
import { cpuSeconds } from '../../../../../test/helpers/cpuSeconds.js';

/** svc-016-02, svc-023-02. Every value is made up: it has the form of a real one and was never issued. */

/** Characters that look random and are the same in every run. */
function random(seed: string, length: number, alphabet: string): string {
  let out = '';
  for (let i = 0; out.length < length; i++) for (const byte of createHash('sha256').update(`${seed}${i}`).digest()) if (byte < 256 - (256 % alphabet.length)) out += alphabet[byte % alphabet.length];
  return out.slice(0, length);
}
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const DIGITS = '0123456789';
const HEX = '0123456789abcdef';
const ALNUM = UPPER + LOWER + DIGITS;
const URLSAFE = `${ALNUM}-_`;
const BASE64 = `${ALNUM}+/`;
const b64 = (text: string) => Buffer.from(text).toString('base64');

const SECRETS: Record<string, string> = {
  'AWS access key ID': `AKIA${random('a', 16, UPPER + DIGITS)}`,
  'AWS temporary key ID': `ASIA${random('b', 16, UPPER + DIGITS)}`,
  'AWS secret access key': random('c', 40, BASE64),
  'OpenAI legacy': `sk-${random('d', 48, ALNUM)}`,
  'OpenAI project': `sk-proj-${random('e', 100, URLSAFE)}`,
  'OpenAI service account': `sk-svcacct-${random('f', 100, URLSAFE)}`,
  OpenRouter: `sk-or-v1-${random('g', 64, HEX)}`,
  Anthropic: `sk-ant-api03-${random('h', 93, URLSAFE)}AA`,
  Groq: `gsk_${random('i', 52, ALNUM)}`,
  'Hugging Face': `hf_${random('j', 34, ALNUM)}`,
  'Google API key': `AIzaSy${random('k', 33, URLSAFE)}`,
  'Google access token': `ya29.${random('l', 120, URLSAFE)}`,
  'Google client secret': `GOCSPX-${random('m', 28, URLSAFE)}`,
  'Azure client secret': `aB1${'8Q~'}${random('n', 34, `${ALNUM}_~.-`)}`,
  'Azure storage connection string': `DefaultEndpointsProtocol=https;AccountName=demo;AccountKey=${random('o', 86, BASE64)}==;EndpointSuffix=core.windows.net`,
  'GitHub classic': `ghp_${random('p', 36, ALNUM)}`,
  'GitHub server': `ghs_${random('q', 36, ALNUM)}`,
  'GitHub fine-grained': `github_pat_${random('r', 22, ALNUM)}_${random('s', 59, ALNUM)}`,
  GitLab: `glpat-${random('t', 20, URLSAFE)}`,
  'Slack bot': `xoxb-${random('u', 12, DIGITS)}-${random('v', 12, DIGITS)}-${random('w', 24, ALNUM)}`,
  'Slack app': `xapp-1-A${random('x', 10, UPPER + DIGITS)}-${random('y', 13, DIGITS)}-${random('z', 64, HEX)}`,
  'Stripe secret': `sk_live_${random('A', 24, ALNUM)}`,
  'Stripe restricted': `rk_live_${random('B', 24, ALNUM)}`,
  'Stripe webhook': `whsec_${random('C', 32, ALNUM)}`,
  SendGrid: `SG.${random('D', 22, URLSAFE)}.${random('E', 43, URLSAFE)}`,
  Shopify: `shpat_${random('F', 32, HEX)}`,
  Atlassian: `ATATT3x${random('G', 180, URLSAFE)}=${random('H', 8, UPPER + DIGITS)}`,
  Linear: `lin_api_${random('I', 40, ALNUM)}`,
  Notion: `ntn_${random('J', 46, ALNUM)}`,
  HubSpot: 'pat-na1-1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d',
  Airtable: `pat${random('K', 14, ALNUM)}.${random('L', 64, HEX)}`,
  Databricks: `dapi${random('M', 32, HEX)}`,
  npm: `npm_${random('N', 36, ALNUM)}`,
  JWT: `${b64('{"alg":"HS256","typ":"JWT"}')}.${b64('{"sub":"1234567890"}').replace(/=/g, '')}.${random('O', 43, URLSAFE)}`,
  'Slack webhook': `https://hooks.slack.com/services/T${random('R', 10, UPPER + DIGITS)}/B${random('S', 10, UPPER + DIGITS)}/${random('T', 24, ALNUM)}`,
  'Discord webhook': `https://discord.com/api/webhooks/${random('U', 19, DIGITS)}/${random('V', 68, URLSAFE)}`,
  Telegram: `123456789:AA${random('W', 33, URLSAFE)}`,
  'Telegram address': `https://api.telegram.org/bot123456789:AA${random('W', 33, URLSAFE)}/sendMessage`,
  'PGP key': `-----BEGIN PGP PRIVATE KEY BLOCK-----\n${random('X', 64, BASE64)}\n-----END PGP PRIVATE KEY BLOCK-----`,
  'signed address': `https://files.example.com/a.pdf?sv=2024&sig=${random('Y', 43, ALNUM)}%3D`,
  'address with a token': `https://app.example.com/reset?token=${random('Z', 24, ALNUM)}`,
  'password in a text': 'password: hunter2',
  'password in German': 'Passwort: hunter2',
  'password in French': 'Mot de passe : hunter2',
  'password in Japanese': 'パスワード：hunter2',
  'password with a full-width equals sign': 'パスワード＝hunter2',
  'password in Thai': 'รหัสผ่าน: hunter2',
  'token in Japanese': 'トークン：Qz7hW3xKp9',
  'API key in Japanese': 'APIキー: Qz7hW3xKp9',
  'secret key in Japanese': '秘密鍵＝Qz7hW3xKp9',
  'client secret in Japanese': 'クライアントシークレット: Qz7hW3xKp9',
  'password in JSON': '{"password": "hunter2"}',
  'token with an invisible character': `xoxb-123456789012-\u200b123456789012-${random('w', 24, ALNUM)}`,
  'private key': `-----BEGIN RSA PRIVATE KEY-----\n${random('P', 64, BASE64)}\n-----END RSA PRIVATE KEY-----`,
  'database URL': 'postgres://report:hunter2@db.example.com:5432/sales',
  'bearer header': `Bearer ${random('Q', 24, ALNUM)}`,
  'basic header': `Basic ${b64('report:hunter2')}`,
};

const ORDINARY: Record<string, string[]> = {
  spreadsheetId: ['1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms', random('s1', 44, URLSAFE)],
  driveFolderId: [`1${random('s2', 32, URLSAFE)}`, `0B${random('s3', 26, URLSAFE)}`],
  calendarId: [`${random('s4', 26, LOWER + DIGITS)}@group.calendar.google.com`],
  databaseId: [random('s5', 32, HEX), '3f0c2a4e-6d1b-4c8f-9a57-2e9d1b7c4a10'],
  key: ['reports/2026.csv', '/invoices/2026/quarterly-report-archive', `exports/${random('s6', 64, HEX)}.parquet`, 'Reports/2026/Quarter1/SalesSummaryEurope'],
  bucket: ['kineticflux-daily-customer-export-bucket'],
  issueKey: ['PROJ-1234'],
  projectKey: ['PROJ'],
  routingKey: ['orders.created.europe-west', 'customer-events.subscription-updated.europe-west'],
  pageToken: [random('s7', 120, URLSAFE)],
  continuationToken: [`${random('s8', 60, BASE64)}==`],
  commitSha: [random('s9', 40, HEX)],
  model: ['~deepseek/deepseek-v4-flash-latest', 'global.anthropic.claude-fable-5-2', 'accounts/fireworks/models/llama-v3p1-405b-instruct'],
  table: ['warehouse_production.customer_addresses.shipping_history'],
  topicArn: ['arn:aws:sns:eu-central-1:123456789012:customer-notifications-production'],
  url: ['https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit#gid=0', 'https://api.example.com/v2/customers?page_size=100'],
  text: [
    'Your password reset is done. Bearer authentication is required.',
    'Password: required, Passwort: siehe Anlage, password: {{vault.password}}',
    'https://example.com/list?token=next&page=2',
    'at 12:30, order 1234567890:42',
    'customer-subscription-updated-notification-europe',
    'Hello {{trigger.body.name}}, token: {{auth.access_token}}',
  ],
  subject: ['CustomerExportDailyBucketProductionEurope'],
};

/** What main refused by its name in headers and passes now. */
const LET_THROUGH = ['continuationToken', 'issueKey', 'nextContinuationToken', 'nextPageToken', 'nextToken', 'next_page_token', 'pageToken', 'partitionKey', 'partitionKeyType', 'projectKey', 'routingKey'];

const TOKEN_OF_SLACK = SECRETS['Slack bot'];
const CREDENTIAL_ID = '3f0c2a4e-6d1b-4c8f-9a57-2e9d1b7c4a10';
const plain = (name: string) => ({ name, type: InputTypeENUM.STRING });

describe('a real secret in an ordinary field', () => {
  it.each(Object.entries(SECRETS))('%s is found, whatever the field is called', (_name, secret) => {
    for (const field of ['text', 'spreadsheetId', 'key', 'pageToken', 'url']) expect([field, hideSecretsInField(plain(field), secret).found]).toEqual([field, true]);
  });

  it.each(Object.entries(SECRETS))('%s is found inside a longer value, and no part of it is left', (_name, secret) => {
    for (const value of [{ headers: { 'X-Custom': secret } }, [{ key: 'note', value: secret }], `Call it with ${secret} please`, { a: [[{ b: secret }]] }]) {
      const { hidden, found } = hideSecretsInField({ name: 'body', type: InputTypeENUM.DATA }, value);
      expect(found).toBe(true);
      expect(JSON.stringify(hidden)).not.toContain(JSON.stringify(secret).slice(1, -1));
    }
  });

  it('a short secret is found by the name beside it', () => {
    for (const value of [{ password: 'hunter2' }, { 'X-Api-Key': 'abc' }, { authorization: ['abc'] }, [{ key: 'apiKey', value: 'hunter2' }], [{ name: 'client_secret', value: 'x1' }], { auth_token: 12345678 }]) {
      expect(hideSecretsInField({ name: 'headers', type: InputTypeENUM.DATA }, value).found).toBe(true);
    }
  });

  it('random characters are found where nothing explains them, or under the name of a credential', () => {
    for (const opaque of [random('t1', 32, HEX), random('t2', 43, URLSAFE), random('t3', 64, ALNUM)]) {
      for (const field of ['text', 'message', 'verifyToken', 'apiKey']) expect([field, opaque, hideSecretsInField(plain(field), opaque).found]).toEqual([field, opaque, true]);
    }
  });

  it('a field that the manifest does not know gets the broad check', () => {
    expect(hideSecretsInField(undefined, ORDINARY.spreadsheetId[0]).found).toBe(true);
  });

  it('a SECRET field takes a reference and nothing else', () => {
    const field = { name: 'pat', type: InputTypeENUM.SECRET };
    for (const value of ['hunter2', ...Object.values(SECRETS)]) expect(hideSecretsInField(field, value).found).toBe(true);
    for (const value of [{ variableName: 'KF_VAR_pat_1a2b3c4d' }, '3f0c2a4e-6d1b-4c8f-9a57-2e9d1b7c4a10']) expect(hideSecretsInField(field, value).found).toBe(false);
  });
});

describe('an ordinary value', () => {
  const cases = Object.entries(ORDINARY).flatMap(([field, values]) => values.map((value) => [field, value] as const));

  it.each(cases)('%s: %s passes', (field, value) => {
    expect(hideSecretsInField(plain(field), value)).toEqual({ hidden: value, found: false });
    expect(hideSecretsInField({ name: 'body', type: InputTypeENUM.DATA }, [{ key: field, value }, { [field]: value }]).found).toBe(false);
  });

  it('an expression or a reference under the name of a credential passes', () => {
    const headers = { Authorization: 'Bearer {{login.access_token}}', 'X-Api-Key': '{{ $vars.key }}', password: { variableName: 'KF_VAR_pw_1a2b3c4d' }, tokens: null, secret: false };
    expect(hideSecretsInField({ name: 'headers', type: InputTypeENUM.DATA }, headers)).toEqual({ hidden: headers, found: false });
  });
});

it('tells the names of credentials from other keys and tokens', () => {
  // The same names stand in the tests of shared-dto and web (writtenCredential.test.ts).
  const credentials =
    'apiKey x-api-key accessKeyId secretAccessKey accountKey authToken access_token verifyToken token token2 password clientSecret Authorization apikey userApikey botToken idToken refreshToken APIKey privateKey oauth2Token bearer credentials signingKey';
  const rest = 'key issueKey projectKey objectKey partitionKey sortKey keywords monkey pageToken nextToken next_page_token continuationToken syncToken tokenCount maxTokens tokenLimit idempotencyKey tokenType cursor text subject apikeyboard';
  expect(credentials.split(' ').filter((n) => !holdsWrittenCredential(n, 'hunter2'))).toEqual([]);
  expect(rest.split(' ').filter((n) => holdsWrittenCredential(n, 'hunter2'))).toEqual([]);
  const others = ALL_MANIFESTS.flatMap((m) => m.inputs.filter((i) => ![InputTypeENUM.SECRET, InputTypeENUM.SECRET_FILE, InputTypeENUM.CONNECTOR_INSTANCE, InputTypeENUM.HANDLE].includes(i.type)).map((i) => i.name));
  expect([...new Set(others.filter(isCredentialName))].sort()).toEqual(['apiKey', 'verifyToken']);
});

describe('a connection that is named like a credential (svc-946-01)', () => {
  const CONNECTION = '01890a5d-ac96-774b-bcce-b302099a8057';
  const fields = ALL_MANIFESTS.flatMap((m) => m.inputs.filter((i) => String(i.type) === String(InputTypeENUM.CONNECTOR_INSTANCE) && isCredentialName(i.name)).map((input) => ({ componentId: m.componentId, input })));
  const components = { listManifests: () => ALL_MANIFESTS };
  const add = (componentId: string, initialConfig: Record<string, unknown>) =>
    addNodeTool.handler({ componentId, position: { x: 0, y: 0 }, initialConfig }, {
      workingFlowData: { nodes: [], edges: [] },
      services: { components, componentAiMetadata: { resolveForComponent: () => Promise.resolve({ aiSystemPromptNotes: null }) } },
    } as unknown as AssistToolContext);

  it('is shown, and the assistant can set it, in every such input', async () => {
    expect(fields.length).toBeGreaterThanOrEqual(20);
    const flow = (componentId: string, data: object) => ({ nodes: [{ id: 'v1', position: { x: 0, y: 0 }, data: { componentId, ...data } }], edges: [] }) as never;
    const wrong: string[] = [];
    for (const { componentId, input } of fields) {
      const where = `${componentId}.${input.name}`;
      const data = { componentId, [input.name]: CONNECTION };
      if (hideSecretsInField(input, CONNECTION).found) wrong.push(`${where} hidden`);
      if (hideSecretsInStep(data, componentInputs(ALL_MANIFESTS))[input.name] !== CONNECTION) wrong.push(`${where} hidden from readers`);
      const args = { vertexId: 'v1', fieldName: input.name, value: CONNECTION };
      if (JSON.stringify(hideSecretsInToolArgs(AssistToolNameENUM.SET_FIELD_VALUE, args, flow(componentId, {}), components)) !== JSON.stringify(args)) wrong.push(`${where} hidden in the call`);
      try {
        applySetField(flow(componentId, {}), components, args);
      } catch (e) {
        wrong.push(`${where} set: ${(e as Error).message}`);
      }
      await Promise.resolve(add(componentId, { [input.name]: CONNECTION })).catch((e: Error) => wrong.push(`${where} add: ${e.message}`));
    }
    expect(wrong).toEqual([]);
  });

  it('is shown in the answer to a form, where only the name of the field is known', () => {
    expect(hideSecretsInValue(CONNECTION, 'openaiCredential')).toBe(CONNECTION);
    expect([hideSecretsInValue(CONNECTION, 'apiKey'), hideSecretsInValue('hunter2', 'openaiCredential')]).toEqual(['[REDACTED]', '[REDACTED]']);
  });

  it('a credential typed into it is still one', () => {
    const [{ componentId, input }] = fields;
    expect(hideSecretsInField(input, 'hunter2').found).toBe(true);
    const flow = { nodes: [{ id: 'v1', position: { x: 0, y: 0 }, data: { componentId } }], edges: [] } as never;
    expect(() => applySetField(flow, components, { vertexId: 'v1', fieldName: input.name, value: 'hunter2' })).toThrow('holds a credential');
  });
});

it('a long identifier stays in an ordinary input that is not called an id, and a credential there does not (svc-941-05)', () => {
  const identifiers = [random('view', 44, UPPER + LOWER + DIGITS), random('voice', 32, HEX), random('bookmark', 40, HEX)];
  const names = 'voice view bookmark startingAfter after before marker offset next assignee owner base database collection workspace pipeline project document'.split(' ');
  const manifestNames = new Set(ALL_MANIFESTS.flatMap((m) => m.inputs.map((i) => i.name)));
  expect(names.filter((name) => !manifestNames.has(name))).toEqual([]);
  for (const name of names) {
    expect([name, identifiers.filter((v) => hideSecretsInField({ name, type: InputTypeENUM.STRING }, v).found)]).toEqual([name, []]);
    expect([name, hideSecretsInField({ name, type: InputTypeENUM.STRING }, `ghp_${random('pat', 36, UPPER + LOWER + DIGITS)}`).found]).toEqual([name, true]);
  }
  // Without a manifest too, as in the answer of a vendor.
  const page = { voice: identifiers[0], view: identifiers[1], bookmark: identifiers[2], starting_after: identifiers[0], voice_id: identifiers[1] };
  expect(hideSecretsInValue(page)).toEqual(page);
  // A text that somebody writes may hold anything.
  for (const name of ['body', 'message', 'text', 'value']) expect(hideSecretsInField({ name, type: InputTypeENUM.STRING }, identifiers[0]).found).toBe(true);
});

it('tells a written value from a variable or an expression', () => {
  const holds = (value: unknown) => holdsWrittenCredential('verifyToken', value);
  expect(['hunter2', 'Bearer abc', 12345, 'x{{node.a}}', 'KF_VAR_a and more'].filter((v) => !holds(v))).toEqual([]);
  expect(['', '  ', '{{node.a}}', 'Bearer {{node.a}}', 'Bearer', 'KF_VAR_pat_1a2b', null, undefined, true, { variableName: 'KF_VAR_a' }].filter(holds)).toEqual([]);
});

describe('the names inside a value', () => {
  const OPAQUE = random('t4', 43, URLSAFE);
  const isHidden = (name: string, value: string) => {
    const inHeaders = hideSecretsInField({ name: 'headers', type: InputTypeENUM.DATA }, { [name]: value }).found;
    // The rows of a table, and what a vendor answers, follow the same rule.
    expect([name, hideSecretsInField({ name: 'headers', type: InputTypeENUM.DATA }, [{ key: name, value }]).found]).toEqual([name, inHeaders]);
    expect([name, hideSecretsInValue({ data: [{ [name]: value }] })]).toEqual([name, { data: [{ [name]: inHeaders ? '[REDACTED]' : value }] }]);
    return inHeaders;
  };

  it('all that main refused by its name is still refused, but for a short list (svc-926-01)', () => {
    const before = 'x functions consumer session stripe openai sendgrid security webhook tenant stream api access secret private account storage event license user admin db master'.split(' ');
    const built = [...before, ...ALL_MANIFESTS.map((m) => m.componentId.split('.')[0])].flatMap((w) => ['key', 'token', 'secret'].flatMap((s) => [`${w}_${s}`, `${w}${s[0].toUpperCase()}${s.slice(1)}`, `x-${w}-${s}`]));
    const names = [
      ...new Set([
        ...built,
        ...ALL_MANIFESTS.flatMap((m) => [...m.inputs, ...m.outputs].map((i) => i.name)),
        'x-functions-key',
        'X-Tenant-Key',
        'password',
        'Authorization',
        'credential',
        'apikey',
        'client_secret',
        'x-goog-api-key',
        'Ocp-Apim-Subscription-Key',
      ]),
    ];
    const refusedByMain = names.filter((n) => isSensitiveKey(n));
    expect(refusedByMain.length).toBeGreaterThan(500);
    expect(refusedByMain.filter((n) => !isHidden(n, 'part 1')).sort()).toEqual(LET_THROUGH);
  });

  it('random characters are ordinary only for a thing', () => {
    for (const name of ['X-Session-Id', 'session_id', 'sessionKey', 'consumerKey', 'streamKey', 'reset_link', 'link', 'path', 'deviceId', 'key', 'note', 'webhookUrl']) expect([name, isHidden(name, OPAQUE)]).toEqual([name, true]);
    for (const name of ['id', 'spreadsheetId', 'file_id', 'parentFolderIds', 'databaseId', 'nextPageToken', 'next_cursor', 'commitSha', 'etag']) expect([name, isHidden(name, OPAQUE)]).toEqual([name, false]);
  });

  describe('what opens the account of somebody, also when it is short (svc-1002-03)', () => {
    const SESSION = random('t5', 31, URLSAFE);
    // The log of a run in production, and what the assistant reads.
    const shown = (value: unknown) => [true, false].map((formsOnly) => JSON.stringify(hideSecretsInValue(value, undefined, formsOnly)));

    it.each([
      ['a session under its name', { session_id: SESSION }],
      ['the same with another name', [{ sessionId: SESSION }, { JSESSIONID: SESSION }, { 'X-Session-Id': SESSION.slice(0, 20) }]],
      ['a session in a text', `login ok, session_id=${SESSION} for 12 minutes`],
      ['a session in a JSON text', `{"user":7,"session_id":"${SESSION}"}`],
      ['a link to set a new password', { note: `https://shop.example/reset-password/${SESSION}` }],
      ['one with the user in front', `Click https://shop.example/accounts/reset/MQ/${SESSION}/ to go on`],
      ['one with a UUID', { url: 'https://shop.example/password/reset/0b7a3c1e-5d0f-4b6e-9a51-3f6f0c0a7f11' }],
      ['a link to sign in', `https://shop.example/magic-link/${SESSION}?lang=en`],
      ['the cookie of express, signed (svc-1008-05)', [{ 'connect.sid': `s%3A${SESSION}.${SESSION}%2Bx%2F` }, { 'connect.sid': `s:${SESSION}.${SESSION}` }]],
      ['that of koa (svc-1016-06)', [{ 'koa.sess': SESSION }, `koa.sess=${SESSION}; path=/`]],
      ['the same in a text', `connect.sid=s%3A${SESSION}.${SESSION}%2Bx; Path=/`],
      ['other names of a session', [{ sid: SESSION }, { session: SESSION }, { laravel_session: SESSION }, { userSession: SESSION }]],
      ...['recover', 'invite', 'accept-invite', 'accept_invitation', 'join', 'invitations', 'confirm', 'confirm-email', 'verify', 'account-recovery'].map((word): [string, unknown] => [
        `a link with /${word}/`,
        `Go to https://shop.example/${word}/${SESSION} today`,
      ]),
    ])('hides %s', (_name, value) => {
      const token = (JSON.stringify(value).match(/[\w-]*\d[\w-]{19,}/g) ?? [SESSION]).at(-1)!;
      for (const text of shown(value)) {
        expect(text).toContain('[REDACTED]');
        expect(text).not.toContain(token);
        expect(text).not.toContain(SESSION.slice(0, 20));
      }
    });

    it.each([
      ['the id of a conversation', { session_id: '0b7a3c1e-5d0f-4b6e-9a51-3f6f0c0a7f11' }],
      ['words', [{ session_id: 'morning-session-2026' }, 'session: tuesday-10-keynote', 'https://docs.example/reset-password/how-to-choose-one-2026', 'https://api.example/devices/reset/factory-settings-v2']],
      ['an expression or a variable', [{ session_id: '{{ login.sessionId }}' }, { session_id: 'KF_VAR_session_a1b2c3d4e5f6' }]],
      [
        'the id of a checkout, which signs nobody in (svc-1008-05)',
        [{ session_id: `cs_test_a1${random('c5', 56, ALNUM)}` }, { session: `cs_live_b1${random('c6', 56, ALNUM)}` }, `https://shop.example/thanks?session_id=cs_test_a1${random('c7', 56, ALNUM)}`],
      ],
      ['the id of a thing at Twilio', { sid: 'SM0123456789abcdef0123456789abcdef', account_sid: 'AC0123456789abcdef0123456789abcdef' }],
      ['an input of a manifest that takes the id of a session (svc-1008-07)', { name: 'session_id', displayName: 'Session', value: SESSION }],
      [
        'words in such a link',
        ['https://docs.example/verify/how-to-check-a-webhook-2026', 'https://discord.example/invite/abcDEF12', 'https://docs.example/join/how-to-join-two-tables-2026', 'https://meet.example/join/123-456-789', { session: 'tuesday-10-keynote-room' }],
      ],
      ['a thing with a short random id', { fileId: SESSION, url: `https://files.example/d/${SESSION}` }],
    ])('leaves %s', (_name, value) => {
      for (const text of shown(value)) expect(text).toBe(JSON.stringify(value));
    });
  });

  it('the schemas of the components and of the credentials stay as they are (svc-065-02)', () => {
    for (const { componentId, inputs, outputs } of ALL_MANIFESTS) expect(hideSecretsInValue({ componentId, inputs, outputs })).toEqual({ componentId, inputs, outputs });
    const registry = new ConnectorRegistryService({} as never, {} as never);
    const vendors = [...new Set(ALL_MANIFESTS.flatMap((m) => m.inputs.map((i) => (i as { vendor?: string }).vendor)))].filter((v): v is string => !!v);
    const schemas = vendors.flatMap((v) => {
      try {
        return [registry.getSchema(v)];
      } catch {
        return [];
      }
    });
    expect(schemas.length).toBeGreaterThan(50);
    for (const schema of schemas) expect(hideSecretsInValue(schema)).toEqual(schema);
  });

  it('a `key` is that of a thing when it looks like one', () => {
    for (const value of ['reports/2026.csv', 'PROJ-1234', 'PROJ', 'readme.txt']) expect([value, isHidden('key', value)]).toEqual([value, false]);
    for (const value of ['hunter2', 'part-1', 'Abc123']) expect([value, hideSecretsInField({ name: 'headers', type: InputTypeENUM.DATA }, { key: value }).found]).toEqual([value, true]);
  });

  it('dates stay, and a value that contains itself ends (svc-926-03)', () => {
    const run = { startedAt: new Date(0), nested: [{ lastUsedAt: new Date(1) }] };
    expect(hideSecretsInValue(run)).toEqual(run);
    const loop: Record<string, unknown> = { a: 1 };
    Object.assign(loop, { b: loop, c: [loop, loop] });
    expect(hideSecretsInValue(loop)).toEqual({ a: 1, b: '[REDACTED]', c: ['[REDACTED]', '[REDACTED]'] });
  });
});

describe('2 MB of the worst text take less than a second (svc-926-02)', () => {
  const SIZE = 2_000_000;
  const fill = (part: string, end = '') => part.repeat(Math.ceil(SIZE / part.length)) + end;
  const worst: Record<string, string> = {
    dots: fill('.', 'x'),
    dashes: fill('-', 'x'),
    tildes: fill('~', 'x'),
    'a word and dots': `a${fill('.', '/')}`,
    'a word and dashes': `a${fill('-', '=')}`,
    'words with dots': fill('a.', '!'),
    'dots in runs': fill(`a${'.'.repeat(5_000)} `),
    'bearer and dots': `Bearer ${fill('.', '!')}`,
    'bearer, a word and dots': `Bearer a${fill('.', '=')}!`,
    bearers: fill('bearer '),
    'bearer and spaces': `bearer${fill(' ')}`,
    'basic and colons': `basic ${b64(fill(':', '\u0000')).slice(0, SIZE)}`,
    'PEM heads': fill('-----BEGIN '),
    'PEM in capitals': `-----BEGIN ${fill('A ')}`,
    'PEM with PRIVATE': `-----BEGIN ${fill('PRIVATE ')}`,
    schemes: fill('a://'),
    'a long scheme': fill('a'),
    'user of a URL': fill('http://a'),
    'password of a URL': fill('http://a:b'),
    colons: fill('a://b:', '@'),
    'Slack addresses': fill('hooks.slack.com/services/a/'),
    'Discord addresses': fill('discord.com/api/webhooks/1234567890/'),
    'Office addresses': fill('webhook.office.com/webhookb2/'),
    digits: fill('1'),
    'digits and colons': fill('123456789:'),
    'account keys': fill('AccountKey='),
    assignments: fill('password='),
    'password and spaces': `password${fill(' ')}`,
    passwords: fill('password:'),
    'password, quoted': fill('password": "a'),
    'query tokens': fill('?token='),
    'one query token': `?token=${fill('a')}`,
    braces: fill('{'),
    'open templates': fill('{{a'),
    'open template': `{{${fill('a')}`,
    spaces: fill(' ', 'x'),
    slashes: fill('/a'),
    'long parts': fill(`${'a'.repeat(40)}/`),
    letters: fill('aB'),
    hex: fill('0a'),
    JWT: `eyJ${'a'.repeat(SIZE / 2)}.${'a'.repeat(SIZE / 2)}!`,
    invisible: fill('\u200b'),
    'token and spaces': `token${fill(' ')}`,
    'Azure secrets': fill('a8Q~'),
    GitLab: `glpat-${fill('a.')}!`,
  };
  it.each(Object.entries(worst))('%s', (_name, text) => {
    // eslint-disable-next-line no-restricted-syntax -- a made-up text
    for (const value of [{ note: text }, { key: text }, { [text.slice(0, 200_000)]: 'x' }]) expect(cpuSeconds(() => hideSecretsInValue(value), 1)).toBeLessThan(1);
    expect(cpuSeconds(() => hideSecretsInField(undefined, text), 1)).toBeLessThan(1);
  });
});

describe('values without a manifest', () => {
  const opaque = random('t1', 32, HEX);
  const run = (tool: AssistToolNameENUM, inputs: unknown) => (hideSecretsInToolArgs(tool, { mode: 'prod', inputs }, undefined, undefined) as { inputs: unknown }).inputs;

  it('the inputs of a run keep all but the forms of credentials, as the person confirms them', () => {
    const inputs = { order: opaque, sheet: ORDINARY.spreadsheetId[0], key: 'PROJ-1', rows: [{ id: 7 }] };
    for (const tool of [AssistToolNameENUM.RUN_FLOW, AssistToolNameENUM.RUN_FLOW_BY_ID]) {
      expect(run(tool, inputs)).toEqual(inputs);
      for (const secret of Object.values(SECRETS)) {
        // What stands around it, as the ordinary part of a connection string, stays (svc-955-01). A run does not start with the mark in it.
        const { order } = run(tool, { order: secret }) as { order: string };
        const [before, after, ...more] = order.split('[REDACTED]');
        expect([order, more, secret.startsWith(before) && secret.endsWith(after), /^$|=$|: "?$/.test(before), /^(?:"\})?$/.test(after), holdsSentinel({ order })]).toEqual([order, [], true, true, true, true]);
      }
    }
    expect(describeRunInputs(inputs)).toBe(` Inputs: ${JSON.stringify(inputs)}`);
    expect(describeRunInputs({ a: 'x'.repeat(5000) })).toMatch(/x… \(\d+ more characters\)$/);
    expect(describeRunInputs({})).toBe('');
  });

  it('a production run is not offered with a credential, and no run with a hidden value', () => {
    for (const tool of [runFlowTool, runFlowByIdTool]) {
      const parse = (mode: string, inputs: unknown) => tool.inputSchema.safeParse({ flowId: CREDENTIAL_ID, mode, inputs }).success;
      expect(parse('prod', { order: opaque })).toBe(true);
      for (const secret of Object.values(SECRETS)) expect(parse('prod', { order: secret })).toBe(false);
      expect(parse('test', { order: '[REDACTED]' })).toBe(false);
      expect(parse('test', { token: 'part of a sample event' })).toBe(true);
    }
  });

  it('the result of a tool, and an answer in a form, are judged by the names in them', () => {
    const result = { spreadsheetId: ORDINARY.spreadsheetId[0], key: 'reports/2026.csv', nextPageToken: ORDINARY.pageToken[0], fields: [{ fieldName: 'databaseId', value: opaque }] };
    expect(hideSecretsInValue(result)).toEqual(result);
    expect(hideSecretsInValue({ finishedAt: new Date(0) })).toEqual({ finishedAt: new Date(0) });
    expect(hideSecretsInValue({ note: opaque, access_token: 'short', data: { x: TOKEN_OF_SLACK } })).toEqual({ note: '[REDACTED]', access_token: '[REDACTED]', data: { x: '[REDACTED]' } });
    expect(hideSecretsInValue(result.spreadsheetId, 'spreadsheetId')).toBe(result.spreadsheetId);
    expect(hideSecretsInValue(TOKEN_OF_SLACK, 'spreadsheetId')).toBe('[REDACTED]');
  });
});

describe('the tools that edit a flow', () => {
  const components = { listManifests: () => ALL_MANIFESTS as never[] };
  const SHEET = '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms';
  const TOKEN = SECRETS['Slack bot'];
  const flow = () => ({ nodes: [{ id: 'v1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'google.gsheets_get_values' } }] as unknown as FlowNode[], edges: [] });
  const set = (value: unknown) => applySetField(flow(), components, { vertexId: 'v1', fieldName: 'spreadsheetId', value });
  const add = (initialConfig: Record<string, unknown>, componentId = 'google.gsheets_get_values') =>
    addNodeTool.handler({ componentId, position: { x: 0, y: 0 }, initialConfig }, {
      workingFlowData: flow(),
      services: { components, componentAiMetadata: { resolveForComponent: () => Promise.resolve({ aiSystemPromptNotes: null }) } },
    } as unknown as AssistToolContext);

  it('set a spreadsheet and refuse a secret, also as [REDACTED]', async () => {
    expect(set(SHEET)).toEqual({ applied: true });
    expect(() => set(TOKEN)).toThrow(/looks like a secret/);
    expect(() => set('[REDACTED]')).toThrow(/hidden from you/);
    await expect(add({ spreadsheetId: SHEET })).resolves.toMatchObject({ aiSystemPromptNotes: null });
    await expect(add({ spreadsheetId: TOKEN })).rejects.toThrow(/secret-shaped/);
    await expect(add({ spreadsheetId: '[REDACTED]' })).rejects.toThrow(/hidden from you/);
    await expect(add({ apiKey: 'hunter2' }, 'generic.webhook_trigger')).rejects.toThrow(/secret-shaped/);
    await expect(add({ unknownField: SHEET })).rejects.toThrow(/secret-shaped/);
  });

  it('keep their arguments as they are, without the secrets', () => {
    const hide = (tool: AssistToolNameENUM, args: unknown) => hideSecretsInToolArgs(tool, args, flow(), components);
    const change = (value: unknown) => ({ kind: 'set_field', vertexId: 'v1', fieldName: 'spreadsheetId', value });
    const node = (value: unknown) => ({ ref: 'a', componentId: 'google.gsheets_get_values', config: { spreadsheetId: value } });
    for (const wrap of [
      [AssistToolNameENUM.SET_FIELD_VALUE, (v: unknown) => ({ vertexId: 'v1', fieldName: 'spreadsheetId', value: v })],
      [AssistToolNameENUM.PROPOSE_FLOW_FIX, (v: unknown) => ({ rationale: 'r', changes: [change(v)] })],
      [AssistToolNameENUM.ADD_NODE, (v: unknown) => ({ componentId: 'google.gsheets_get_values', position: { x: 0, y: 0 }, initialConfig: { spreadsheetId: v } })],
      [AssistToolNameENUM.GENERATE_FLOW, (v: unknown) => ({ nodes: [node(v)], edges: [] })],
    ] as const) {
      expect(hide(wrap[0], wrap[1](SHEET))).toEqual(wrap[1](SHEET));
      expect(hide(wrap[0], wrap[1](TOKEN))).toEqual(wrap[1]('[REDACTED]'));
    }
    expect(JSON.stringify(hide(AssistToolNameENUM.PROPOSE_FLOW_FIX, { rationale: TOKEN, changes: [{ ...change('x'), fieldName: TOKEN }, TOKEN] }))).not.toContain(TOKEN);
    expect(hide(AssistToolNameENUM.SET_FIELD_VALUE, TOKEN)).toBe('[REDACTED]');
  });
});

describe('a longer text in which a credential stands (svc-1023-01)', () => {
  const KEY_LINES = ['MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj', 'AgEAAoIBAQC7VJTUt9Us8cKjMzEfYyjiWA4R4'];
  const around = (line: string) => `Report for May\n${line}\nAll 12 rows were written.`;

  it.each([
    ['Password: kX9qLmZ2p', 'Password: [REDACTED]'],
    ['the key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz, use it', 'the key is [REDACTED], use it'],
    ['cannot reach postgres://app:kX9qLmZ2p@db.invalid/x now', 'cannot reach postgres://app:[REDACTED]@db.invalid/x now'],
    ['curl -H "Authorization: Bearer aB3xK9qLmZ2p" https://a.invalid', 'curl -H "Authorization: [REDACTED]" https://a.invalid'],
    ['see https://a.invalid/f?sig=aB3xK9qLmZ2pQw7R&x=1 today', 'see https://a.invalid/f?sig=[REDACTED]&x=1 today'],
    ['Passwort: kX9qLmZ2p,rest4', 'Passwort: [REDACTED]'],
    [`пароль：${'aB3xK9qLmZ'.repeat(30)}`, 'пароль：[REDACTED]'],
    [`-----BEGIN PRIVATE KEY-----\n${KEY_LINES.join('\n')}\n-----END PRIVATE KEY-----`, '[REDACTED]'],
    ['AKIA\u200BIOSFODNN7EXAMPLE is old', '[REDACTED] is old'],
    // The forms of svc-1016-06, by their place
    ['koa.sess=k3J9xQ2mLp8RtV5wZ7bN; path=/', 'koa.sess=[REDACTED]; path=/'],
    ['open https://shop.example/accept-invite/k3J9xQ2mLp8RtV5wZ7bN?lang=en today', 'open https://shop.example/accept-invite/[REDACTED]?lang=en today'],
    ['next=https%3A%2F%2Fapp%3Aa%2Fpw-1%40example.com%2Fa&x=1', 'next=https%3A%2F%2Fapp%3A[REDACTED]%40example.com%2Fa&x=1'],
    ['http://app:a long pw-1 here@localhost is down', 'http://app:[REDACTED]@localhost is down'],
    ['postgres://{{u}}:pre{{p}}post1@db/shop', 'postgres://{{u}}:[REDACTED]@db/shop'],
    // A password in an address may end like a call, or begin like a template (svc-1023-01)
    ['git clone https://ann:kX9qLmZ2p(1)@git.example/a.git', 'git clone https://ann:[REDACTED]@git.example/a.git'],
    ['postgres://app:kX9qLmZ2p(1)@db/x', 'postgres://app:[REDACTED]@db/x'],
    ['app:kX9qLmZ2p(1)@tcp(db:3306)/x', 'app:[REDACTED]@tcp(db:3306)/x'],
    ['jdbc:oracle:thin:app/kX9qLmZ2p(1)@h', 'jdbc:oracle:thin:app/[REDACTED]@h'],
    ['postgres://app:${kX9qLmZ2p@db/x', 'postgres://app:[REDACTED]@db/x'],
    ['postgres://ann:{{p}}/kX9qLmZ2p@db/shop', 'postgres://ann:[REDACTED]@db/shop'],
    ['https://ann:{{p}}#kX9qLmZ2p@git.example/a.git', 'https://ann:[REDACTED]@git.example/a.git'],
    // What a sign cut off from a value goes too, up to the next name or the end of what holds it
    ['pwd=kX9qLmZ2p,Rt5<a&w7 next', 'pwd=[REDACTED] next'],
    ['Passwort: kX9qLmZ2p"rest4', 'Passwort: [REDACTED]'],
    ['password=kX9q,LmZ2p<Rt5&w7 next, sk-ant-api03-abcdefghijklmnopqrstuvwxyz', 'password=[REDACTED] next, [REDACTED]'],
    ["password: 'kX9qLmZ2p', user: 'ann'", "password: '[REDACTED]', user: 'ann'"],
    ['password=kX9qLmZ2p,user=ann', 'password=[REDACTED],user=ann'],
    ['<password>kX9qLmZ2p</password><user>ann</user>', '<password>[REDACTED]</password><user>ann</user>'],
    // An expression ends what is before it, and one that names a credential is none
    ['{{ $steps.a.password=kX9qLmZ2p }} and kX9qLmZ2p7 stay', '{{ $steps.a.password=kX9qLmZ2p }} and kX9qLmZ2p7 stay'],
    ...['koa.sess.sig', 'session', 'laravel_session', '.AspNetCore.Session'].map((name) => [`Set-Cookie ${name}=k3J9xQ2mLp8RtV5wZ7bN; path=/`, `Set-Cookie ${name}=[REDACTED]; path=/`]),
  ])('loses only the credential in %j', (line, shown) => {
    expect(hideSecretsInValue(around(line))).toBe(around(shown));
    expect(hideSecretsInValue({ body: around(line) }, undefined, true)).toEqual({ body: around(shown) });
    expect(hideSecretsInValue(JSON.stringify({ body: around(line) }))).toBe(JSON.stringify({ body: around(shown) }));
  });

  it.each([
    'http://{{host}}:{{port}}/x and then a@b.com',
    'http://api.example.com:{{port}}/users/a@b.com',
    'http://localhost:{{port}}/@scope/x',
    'postgres://db:{{port}}/shop and a@b.com',
    'postgres://${user}:${password}@${host}/shop',
    'postgres://{{u}}:{{p}}@db/shop',
    'the session: cs_test_a1B2c3D4e5F6g7H8i9J0',
  ])('leaves a template or the id of a thing: %j', (line) => {
    expect(hideSecretsInValue(around(line))).toBe(around(line));
  });

  it.each(['password = input("Password: ")\nprint("done")', 'password: ${DB_PASSWORD_1}', 'password = getPassword1()', 'password: {{ $steps.a1.password }}', 'A key file begins with -----BEGIN PRIVATE KEY----- and ends with a like line.'])(
    'loses nothing of %j',
    (line) => {
      expect(hideSecretsInValue(around(line))).toBe(around(line));
    },
  );

  it('a private key that was cut off is hidden to the end', () => {
    expect(hideSecretsInValue(`a\n-----BEGIN RSA PRIVATE KEY-----\n${KEY_LINES.join('\n12:00 INFO ')}`)).toBe('a\n[REDACTED]');
  });

  it('what is said about a credential is none', () => {
    const usage = { token_count: 812, password_policy: 'at least 12 characters', secretType: 'opaque', token_expiry: '2026-12-24' };
    expect(hideSecretsInValue(usage)).toEqual(usage);
    expect(hideSecretsInValue({ token: 812 })).toEqual({ token: '[REDACTED]' });
  });

  // A mark inside a text cannot be told from a text that mentions it, so it would be written or run.
  it('is hidden whole where it can come back', () => {
    const text = around('the key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz, use it');
    const field = hideSecretsInField({ name: 'body', type: InputTypeENUM.STRING }, text).hidden;
    const args = hideSecretsInToolArgs(AssistToolNameENUM.RUN_FLOW, { mode: 'test', inputs: { note: text } }, undefined, undefined) as { inputs: { note: string } };
    expect([field, args.inputs.note]).toEqual(['[REDACTED]', '[REDACTED]']);
    expect(holdsSentinel(args)).toBe(true);
  });

  it.each([['-----BEGIN PRIVATE KEY----- '], ['password=aB3xK9qLmZ,'], ['password=ab1cdefg,'], ['password=ab1cdefg>'], ['http://a:\0/']])('2 MB of %j take little time', (part) => {
    const text = `${part.repeat(2_000_000 / part.length)} sk-ant-api03-abcdefghijklmnopqrstuvwxyz`;
    expect(cpuSeconds(() => hideSecretsInValue(text), 1)).toBeLessThan(1);
  });
});
