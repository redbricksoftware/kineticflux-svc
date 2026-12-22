import { createHash } from 'node:crypto';
import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';
import { AssistToolNameENUM, type FlowNode, InputTypeENUM } from '@kineticflux/shared-dto';
import type { AssistToolContext } from '../../types.js';
import { addNodeTool } from '../add-node.tool.js';
import { applySetField } from '../apply-set-field.js';
import { runFlowByIdTool } from '../../org/run-flow-by-id.tool.js';
import { runFlowTool } from '../../run/run-flow.tool.js';
import { describeRunInputs, hideSecretsInField, hideSecretsInToolArgs, hideSecretsInValue, isCredentialName } from '../config-secrets.js';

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
  text: ['Your password reset is done. Bearer authentication is required.', 'customer-subscription-updated-notification-europe', 'Hello {{trigger.body.name}}, token: {{auth.access_token}}'],
  subject: ['CustomerExportDailyBucketProductionEurope'],
};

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
  const names = ['apiKey', 'x-api-key', 'accessKeyId', 'secretAccessKey', 'accountKey', 'authToken', 'access_token', 'verifyToken', 'token', 'password', 'clientSecret', 'Authorization', 'apikey', 'botToken', 'idToken', 'refreshToken'];
  expect(names.filter((n) => !isCredentialName(n))).toEqual([]);
  const others = ALL_MANIFESTS.flatMap((m) => m.inputs.filter((i) => ![InputTypeENUM.SECRET, InputTypeENUM.SECRET_FILE, InputTypeENUM.CONNECTOR_INSTANCE, InputTypeENUM.HANDLE].includes(i.type)).map((i) => i.name));
  expect([...new Set(others.filter(isCredentialName))].sort()).toEqual(['apiKey', 'verifyToken']);
});

describe('values without a manifest', () => {
  const opaque = random('t1', 32, HEX);
  const run = (tool: AssistToolNameENUM, inputs: unknown) => (hideSecretsInToolArgs(tool, { mode: 'prod', inputs }, undefined, undefined) as { inputs: unknown }).inputs;

  it('the inputs of a run keep all but the forms of credentials, as the person confirms them', () => {
    const inputs = { order: opaque, sheet: ORDINARY.spreadsheetId[0], key: 'PROJ-1', rows: [{ id: 7 }] };
    for (const tool of [AssistToolNameENUM.RUN_FLOW, AssistToolNameENUM.RUN_FLOW_BY_ID]) {
      expect(run(tool, inputs)).toEqual(inputs);
      for (const secret of Object.values(SECRETS)) expect(run(tool, { order: secret })).toEqual({ order: '[REDACTED]' });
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
