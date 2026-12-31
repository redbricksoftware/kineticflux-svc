/** The saved steps of the runner's tests/upgrade/savedGraphs.ts, so that svc and a run are held to the same result (D122). Change both. */
import { COMPONENT_NODE_TYPE } from '@kineticflux/shared-dto';
import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';
import type { UpgradableEdge, UpgradableGraph, UpgradeDecision, UpgradeStatus } from '@kineticflux/shared-dto/upgrade';

type Values = Record<string, unknown>;

const eventTypes = ALL_MANIFESTS.find(({ componentId }) => componentId === 'zendesk.zendesk_events_trigger')?.inputs.find(({ name }) => name === 'eventTypes');
const SUPPORTED_EVENT_TYPES = (eventTypes && 'options' in eventTypes ? eventTypes.options : []) as readonly string[];

/** One step as an older version saved it. Data only, so that svc can use the same graphs. */
export interface SavedStep {
  name: string;
  componentId: string;
  from: number;
  values: Values;
  /** The inputs that get their value by a wire, and what it brings. */
  wired?: Values;
  /** `current`: it has the live version, so nothing is said about it. */
  status: Extract<UpgradeStatus, 'upgraded' | 'decide' | 'review'> | 'current';
  /** With `upgraded`: what `build` gets of these fields; `undefined` is "nothing". */
  gets?: Values;
  /** With `decide` and `review`: what a person is asked, and what `build` gets with the answer. */
  asks?: { input: string; proposed?: unknown; answer: UpgradeDecision; gets: Values };
}

export const CONNECTION = '11111111-1111-4111-8111-111111111111';
const connectorInstanceId = CONNECTION;

const bigcommerce = { componentId: 'bigcommerce.create_product', values: { connectorInstanceId, name: 'Cup', type: 'physical', weight: 3, price: 1999 } };
const calendar = {
  componentId: 'google.gcal_create_event',
  values: { connectorInstanceId, summary: 'Talk', startDateTime: '2027-01-01T10:00:00Z', endDateTime: '2027-01-01T11:00:00Z', attendees: 'a@example.invalid' },
};
const generate = { componentId: 'huggingface.huggingface_generate', values: { connectorInstanceId, prompt: 'Hi', temperature: '0.7', returnFullText: true } };
const rates = {
  componentId: 'shipstation.shipstation_get_rates',
  values: { connectorInstanceId, carrierCode: 'ups', fromPostalCode: '10115', toPostalCode: '20095', toCountry: 'DE', weightUnits: 'ounces' },
};
const http = { componentId: 'kineticflux.http_request', values: { method: 'GET', url: 'https://api.example.invalid/x' } };
const deal = { componentId: 'pipedrive.pipedrive_create_deal', values: { connectorInstanceId, title: 'T' } };
const github = 'github.github_webhook_trigger';
const sheets = { connectorInstanceId, spreadsheetId: 's', range: 'A1' };
const rows = { wired: { values: [['=A1']] } };
const llm = 'kineticflux.llm';
const slack = 'slack.slack_events_trigger';
const logger = 'core.logger';
const ADP_EVENT = 'New Hire';
const FILE = { handleType: 'file', bytes: new Uint8Array([1]), filename: 'f', mimeType: 'text/plain', sizeBytes: 1 };
const zendesk = 'zendesk.zendesk_events_trigger';

const recipients = [
  { email: 'a@example.invalid', name: 'A' },
  { email: 'b@example.invalid', name: 'B', recipientId: '7' },
  { email: 'c@example.invalid', name: 'C', roleName: 'Client' },
];
const roles = recipients.map((recipient, i) => ({ ...recipient, roleName: ['signer1', '7', 'Client'][i] }));
const envelope = { componentId: 'docusign.docusign_send_envelope', from: 1, values: { connectorInstanceId, emailSubject: 'S', templateId: 't', recipients } };
const poller = { componentId: 'core.api-poller', values: { httpConnection: CONNECTION, url: 'https://api.example.invalid/x' } };
const query = { componentId: 'snowflake.snowflake-query', values: { connectorInstanceId, query: 'select 1' } };
const points = { componentId: 'qdrant.qdrant_delete_vectors', from: 1, values: { connectorInstanceId, collectionName: 'c' } };
const record = { componentId: 'quickbase.quickbase_update_record', from: 1, values: { connectorInstanceId, tableId: 't' } };
const speech = { componentId: 'core.text-to-speech', from: 2, values: { voice: 'v', text: 'Hi', elevenlabsCredential: CONNECTION, openaiCredential: CONNECTION } };
const files = { httpConnection: CONNECTION, url: 'https://api.example.invalid/x' };

/** For each migrator at least one; tests/upgrade/savedGraphs.test.ts fails for one without. */
export const SAVED_STEPS: readonly SavedStep[] = [
  // What the older version took and the live one refuses. (D137)
  ...['list-invoices', 'list-purchase-orders', 'list-suppliers'].map((name) => ({
    name: 'a limit that had no effect',
    componentId: `coupa.coupa-${name}`,
    from: 1,
    values: { connectorInstanceId, limit: 200 },
    status: 'upgraded' as const,
    gets: { limit: 50 },
  })),
  { name: 'a limit that is low enough', componentId: 'coupa.coupa-list-invoices', from: 1, values: { connectorInstanceId, limit: 20 }, status: 'upgraded', gets: { limit: 20 } },
  { name: 'a limit from another step', componentId: 'coupa.coupa-list-invoices', from: 1, values: { connectorInstanceId }, wired: { limit: 20 }, status: 'upgraded', gets: { limit: 20 } },
  { name: 'a limit that had no effect', componentId: 'orderful.orderful_list_connections', from: 1, values: { connectorInstanceId, limit: 500 }, status: 'upgraded', gets: { limit: 100 } },
  {
    name: 'a limit that had no effect',
    componentId: 'ortto.ortto_list_activities',
    from: 1,
    values: { connectorInstanceId, limit: 500 },
    status: 'review',
    asks: { input: 'personId', answer: { value: 'p' }, gets: { limit: 40, personId: 'p' } },
  },
  {
    name: 'more entries than come at once',
    componentId: 'redis-streams.redis-stream-read',
    from: 2,
    values: { connectorInstanceId, streams: 's', ids: '0', count: 20_000 },
    status: 'decide',
    asks: { input: 'count', proposed: 10_000, answer: { value: 10_000 }, gets: { count: 10_000 } },
  },
  {
    name: 'more than 15 minutes',
    ...poller,
    from: 6,
    values: { ...poller.values, intervalMs: 60_000, maxAttempts: 60 },
    status: 'decide',
    asks: { input: 'maxAttempts', proposed: 16, answer: { value: 16 }, gets: { intervalMs: 60_000, maxAttempts: 16 } },
  },
  { name: 'less than 15 minutes', ...poller, from: 6, values: { ...poller.values, maxAttempts: 60 }, status: 'upgraded', gets: { maxAttempts: 60 } },
  {
    name: 'a file larger than 50 MB',
    componentId: 'core.file-download',
    from: 2,
    values: { ...files, maxSizeMb: 200 },
    status: 'decide',
    asks: { input: 'maxSizeMb', proposed: 50, answer: { value: 50 }, gets: { maxSizeMb: 50 } },
  },
  {
    name: 'a file larger than 50 MB',
    componentId: 'core.file-upload',
    from: 2,
    values: { ...files, maxSizeMb: '100' },
    wired: { file: FILE },
    status: 'decide',
    asks: { input: 'maxSizeMb', proposed: 50, answer: { value: 50 }, gets: { maxSizeMb: 50 } },
  },
  {
    name: 'more rows than one step takes',
    ...query,
    from: 1,
    values: { ...query.values, maxRows: 500_000 },
    status: 'decide',
    asks: { input: 'maxRows', proposed: 100_000, answer: { value: 100_000 }, gets: { maxRows: 100_000 } },
  },
  {
    name: 'a file transfer',
    ...query,
    from: 2,
    values: { ...query.values, query: '-- load\nput file:///tmp/a @stage' },
    status: 'decide',
    asks: { input: 'query', answer: { value: 'select 2' }, gets: { query: 'select 2' } },
  },
  {
    name: 'no rows',
    componentId: 'snowflake.snowflake-insert-rows',
    from: 1,
    values: { connectorInstanceId, database: 'd', schema: 's', table: 't', rows: [] },
    status: 'decide',
    asks: { input: 'rows', answer: { value: [{ a: 1 }] }, gets: { rows: [{ a: 1 }] } },
  },
  {
    name: 'too many rows',
    componentId: 'snowflake.snowflake-insert-rows',
    from: 2,
    values: { connectorInstanceId, database: 'd', schema: 's', table: 't', rows: Array.from({ length: 100_001 }, () => 1) },
    status: 'decide',
    asks: { input: 'rows', answer: { value: [{ a: 1 }] }, gets: { rows: [{ a: 1 }] } },
  },
  {
    name: 'no fields',
    componentId: 'm365.m365-create-sharepoint-list-item',
    from: 2,
    values: { connectorInstanceId, siteId: 's', listId: 'l', fields: null },
    status: 'decide',
    asks: { input: 'fields', proposed: {}, answer: { value: { Title: 'T' } }, gets: { fields: { Title: 'T' } } },
  },
  {
    name: 'no items',
    componentId: 'm365.m365-list-onedrive-items',
    from: 1,
    values: { connectorInstanceId, top: 0 },
    status: 'decide',
    asks: { input: 'top', answer: { value: 5 }, gets: { top: 5 } },
  },
  { name: 'recipients without a role', ...envelope, status: 'decide', asks: { input: 'recipients', proposed: roles, answer: { value: roles }, gets: { recipients: roles } } },
  { name: 'recipients without a template', ...envelope, values: { ...envelope.values, templateId: '' }, status: 'upgraded', gets: { recipients } },
  { name: 'recipients with a role', ...envelope, values: { ...envelope.values, recipients: [{ email: 'a@example.invalid', name: 'A', recipientId: 'Client' }, recipients[2]] }, status: 'upgraded' },
  {
    name: 'a filter that selects every point',
    ...points,
    values: { ...points.values, filter: { must: [] } },
    status: 'decide',
    asks: { input: 'filter', answer: { value: { must: [{ key: 'k', match: { value: 1 } }] } }, gets: { filter: { must: [{ key: 'k', match: { value: 1 } }] } } },
  },
  { name: 'IDs, and a filter left over', ...points, values: { ...points.values, ids: ['1'], filter: { must: [] } }, status: 'upgraded', gets: { ids: ['1'] } },
  {
    name: 'a record without its ID',
    ...record,
    values: { ...record.values, recordData: '{"6":{"value":"x"}}' },
    status: 'decide',
    asks: { input: 'recordData', answer: { value: '{"3":{"value":1},"6":{"value":"x"}}' }, gets: { recordData: '{"3":{"value":1},"6":{"value":"x"}}' } },
  },
  { name: 'records with their IDs', ...record, values: { ...record.values, recordData: '[{"3":{"value":"{{src.id}}"}}]' }, wired: { id: 5 }, status: 'upgraded', gets: { recordData: '[{"3":{"value":"5"}}]' } },
  {
    name: 'FLAC of ElevenLabs',
    ...speech,
    values: { ...speech.values, provider: 'elevenlabs', model: 'eleven_turbo_v2', format: 'flac' },
    status: 'decide',
    asks: { input: 'format', proposed: 'mp3', answer: { value: 'mp3' }, gets: { format: 'mp3' } },
  },
  { name: 'FLAC of OpenAI', ...speech, values: { ...speech.values, provider: 'openai', format: 'flac' }, status: 'upgraded', gets: { format: 'flac' } },
  {
    name: 'too many documents',
    componentId: 'core.vector-search',
    from: 1,
    values: { provider: 'inMemory', operation: 'upsert', documents: Array.from({ length: 1001 }, () => ({ text: 't', embedding: [1] })) },
    status: 'decide',
    asks: { input: 'documents', answer: { value: [{ text: 't', embedding: [1] }] }, gets: { documents: [{ text: 't', embedding: [1] }] } },
  },
  {
    name: 'a price that may be cents',
    ...bigcommerce,
    from: 1,
    status: 'decide',
    asks: { input: 'price', proposed: '19.99', answer: { value: '19.99' }, gets: { price: '19.99', weight: '3' } },
  },
  { name: 'a price of 0', ...bigcommerce, values: { ...bigcommerce.values, price: 0 }, from: 1, status: 'upgraded', gets: { price: '0', weight: '3' } },
  {
    name: 'a wire into the price',
    ...bigcommerce,
    values: { ...bigcommerce.values, price: undefined },
    wired: { price: '19.99' },
    from: 1,
    status: 'decide',
    asks: { input: 'price', answer: { keep: true }, gets: { price: '19.99', weight: '3' } },
  },
  {
    name: 'a variable as the price',
    ...bigcommerce,
    values: { ...bigcommerce.values, price: '{{src.cents}}' },
    wired: { cents: '19.99' },
    from: 1,
    status: 'decide',
    asks: { input: 'price', answer: { value: '{{src.cents}}' }, gets: { price: '19.99', weight: '3' } },
  },
  { name: 'a price filled in anew on the old step', ...bigcommerce, values: { ...bigcommerce.values, price: '19.99' }, from: 1, status: 'upgraded', gets: { price: '19.99', weight: '3' } },

  { name: 'the default that made numbers', componentId: 'core.csv-parser', from: 1, values: { operation: 'parse', data: 'zip\n01234' }, status: 'upgraded', gets: { dynamicTyping: true, data: 'zip\n01234' } },
  { name: 'numbers switched off', componentId: 'core.csv-parser', from: 1, values: { operation: 'parse', data: 'a', dynamicTyping: false }, status: 'upgraded', gets: { dynamicTyping: false } },
  { name: 'version 2, whose default makes text', componentId: 'core.csv-parser', from: 2, values: { operation: 'parse', data: 'a' }, status: 'upgraded', gets: { dynamicTyping: false } },

  { name: 'the output with another name', componentId: 'core.delay', from: 1, values: { mode: 'duration', durationMs: 1 }, wired: { passthrough: 'brought' }, status: 'upgraded', gets: { durationMs: 1, passthrough: 'brought' } },

  { name: 'no sign-in fields', ...http, values: { ...http.values, connectorInstanceId }, from: 1, status: 'upgraded', gets: { connectorInstanceId, url: http.values.url } },
  {
    name: 'a connection, and the old sign-in left over',
    ...http,
    values: { ...http.values, connectorInstanceId, authType: 'bearer', authBearerToken: 'left-over' },
    from: 1,
    status: 'upgraded',
    gets: { connectorInstanceId, authType: undefined, authBearerToken: undefined },
  },
  {
    name: 'a sign-in in the step',
    ...http,
    values: { ...http.values, authType: 'bearer', authBearerToken: 'in-the-step' },
    from: 1,
    status: 'decide',
    asks: { input: 'connectorInstanceId', answer: { value: CONNECTION }, gets: { connectorInstanceId, authBearerToken: undefined } },
  },

  {
    name: 'neither a sign-in nor a connection',
    ...http,
    from: 1,
    status: 'decide',
    asks: { input: 'connectorInstanceId', answer: { value: CONNECTION }, gets: { connectorInstanceId } },
  },

  { name: 'one event type', componentId: github, from: 1, values: { eventType: 'push' }, status: 'upgraded', gets: { eventTypes: ['push'], eventType: undefined } },
  { name: 'every event', componentId: github, from: 1, values: {}, status: 'upgraded', gets: { eventTypes: [] } },

  {
    name: 'a connection of their own',
    componentId: llm,
    from: 2,
    values: { provider: 'openai', model: 'gpt-6.1-terra', openaiCredential: CONNECTION },
    status: 'upgraded',
    gets: { modelSource: 'BYO', provider: 'openai', openaiCredential: CONNECTION },
  },
  {
    name: 'nothing of their own',
    componentId: llm,
    from: 2,
    values: {},
    status: 'decide',
    asks: { input: 'modelSource', answer: { value: 'KF_TIER' }, gets: { modelSource: 'KF_TIER' } },
  },
  {
    // Version 1 could be published like this: the address of Ollama had a default, and nothing was saved.
    name: 'Ollama at its default address',
    componentId: llm,
    from: 1,
    values: { provider: 'ollama', model: 'llama3' },
    status: 'decide',
    asks: { input: 'modelSource', answer: { value: 'KF_TIER' }, gets: { modelSource: 'KF_TIER' } },
  },
  { name: 'nothing chosen, while the managed models were the default', componentId: llm, from: 8, values: {}, status: 'upgraded', gets: { modelSource: 'KF_TIER', tier: 'FOCUS' } },
  { name: 'the managed models, chosen, and a connection left over', componentId: llm, from: 3, values: { modelSource: 'KF_TIER', anthropicCredential: CONNECTION }, status: 'upgraded', gets: { modelSource: 'KF_TIER' } },
  {
    name: 'a key in the step',
    componentId: llm,
    from: 1,
    values: { provider: 'openai', model: 'gpt-6.1-terra', apiKey: 'in-the-step' },
    status: 'decide',
    asks: { input: 'openaiCredential', answer: { value: CONNECTION }, gets: { modelSource: 'BYO', openaiCredential: CONNECTION, apiKey: undefined } },
  },
  {
    name: 'an address in the step',
    componentId: llm,
    from: 1,
    values: { provider: 'ollama', model: 'llama3', baseUrl: 'http://ollama.invalid' },
    status: 'decide',
    asks: { input: 'ollamaConnection', answer: { value: CONNECTION }, gets: { modelSource: 'BYO', ollamaConnection: CONNECTION, model: 'llama3', baseUrl: undefined } },
  },
  {
    name: 'a connection of their own, and a model that is gone',
    componentId: llm,
    from: 2,
    values: { anthropicCredential: CONNECTION, model: 'claude-opus-4-20250514' },
    status: 'review',
    asks: { input: 'model', answer: { value: 'claude-sonnet-5-6' }, gets: { modelSource: 'BYO', model: 'claude-sonnet-5-6' } },
  },

  {
    name: 'no choice of how to write',
    componentId: 'google.gsheets_update_values',
    from: 1,
    values: sheets,
    ...rows,
    status: 'decide',
    asks: { input: 'valueInputOption', proposed: 'RAW', answer: { value: 'USER_ENTERED' }, gets: { valueInputOption: 'USER_ENTERED' } },
  },
  { name: 'a choice of how to write', componentId: 'google.gsheets_update_values', from: 1, values: { ...sheets, valueInputOption: 'USER_ENTERED' }, ...rows, status: 'upgraded', gets: { valueInputOption: 'USER_ENTERED' } },
  { name: 'no choice, made when RAW was the default', componentId: 'google.gsheets_update_values', from: 2, values: sheets, ...rows, status: 'upgraded', gets: { valueInputOption: 'RAW' } },
  {
    name: 'no choice of how to write',
    componentId: 'google.gsheets_append_values',
    from: 1,
    values: sheets,
    ...rows,
    status: 'decide',
    asks: { input: 'valueInputOption', proposed: 'RAW', answer: { keep: true }, gets: { valueInputOption: 'RAW' } },
  },

  { name: 'the output with another name', componentId: 'constantcontact.constantcontact_list_campaigns', from: 1, values: { connectorInstanceId, limit: 5 }, status: 'upgraded', gets: { limit: 5 } },

  { name: 'no limit', componentId: 'snowflake.snowflake-query', from: 1, values: { connectorInstanceId, query: 'SELECT 1' }, status: 'upgraded', gets: { maxRows: 100_000 } },
  { name: 'a limit', componentId: 'snowflake.snowflake-query', from: 1, values: { connectorInstanceId, query: 'SELECT 1', maxRows: 5 }, status: 'upgraded', gets: { maxRows: 5 } },
  { name: 'made with the limit', componentId: 'snowflake.snowflake-query', from: 2, values: { connectorInstanceId, query: 'SELECT 1' }, status: 'upgraded', gets: { maxRows: 10_000 } },

  { name: 'nothing selected', componentId: 'adp.adp_trigger', from: 3, values: { event_types: [] }, status: 'decide', asks: { input: 'event_types', answer: { value: [] }, gets: { event_types: [] } } },
  {
    name: 'nothing selected, with the old secret',
    componentId: 'adp.adp_trigger',
    from: 1,
    values: { api_key: 'in-the-step' },
    status: 'decide',
    asks: { input: 'event_types', answer: { value: [ADP_EVENT] }, gets: { event_types: [ADP_EVENT], api_key: undefined } },
  },
  { name: 'a selection', componentId: 'adp.adp_trigger', from: 3, values: { event_types: [ADP_EVENT] }, status: 'upgraded', gets: { event_types: [ADP_EVENT] } },
  { name: 'every event, made with version 4', componentId: 'adp.adp_trigger', from: 4, values: {}, status: 'upgraded', gets: {} },

  ...(
    [
      ['core.api-poller', { url: 'https://a.invalid' }, 'authHeader', 'httpConnection'],
      ['core.file-download', { url: 'https://a.invalid' }, 'authHeader', 'httpConnection'],
      ['core.discord-message', { content: 'c' }, 'webhookUrl', 'discordConnection'],
      ['core.database-query', { provider: 'mysql', sql: 'SELECT 1' }, 'connectionString', 'mysqlConnection'],
      ['core.embedding', { text: 't', provider: 'cohere', model: 'embed-english-v3.0' }, 'apiKey', 'cohereCredential'],
      ['core.sms-send', { to: '+15550100', body: 'b' }, 'authToken', 'twilioCredential'],
      ['core.speech-to-text', { provider: 'openai', model: 'gpt-transcribe' }, 'apiKey', 'openaiCredential'],
      ['core.text-to-speech', { voice: 'alloy', text: 't' }, 'apiKey', 'openaiCredential'],
      ['core.vector-search', { provider: 'pgvector', tableName: 't', queryVector: [1] }, 'connectionString', 'postgresConnection'],
    ] as const
  ).flatMap(([componentId, values, old, connection]): SavedStep[] => [
    {
      name: `${old} in the step`,
      componentId,
      from: 1,
      values: { ...values, [old]: 'in-the-step' },
      status: 'decide',
      asks: { input: connection, answer: { value: CONNECTION }, gets: { [connection]: CONNECTION, [old]: undefined } },
    },
    { name: `a connection, and ${old} left over`, componentId, from: 1, values: { ...values, [old]: 'left-over', [connection]: CONNECTION }, status: 'upgraded', gets: { [connection]: CONNECTION, [old]: undefined } },
    // The step had no sign-in, which the live version cannot say without a connection.
    { name: `neither ${old} nor a connection`, componentId, from: 1, values, status: 'review' },
  ]),
  {
    name: 'a password as text',
    componentId: 'auth0.auth0_create_user',
    from: 1,
    values: { connectorInstanceId, email: 'a@example.invalid', password: 'in-the-step' },
    status: 'review',
    asks: { input: 'password', answer: { value: CONNECTION }, gets: { password: 'resolved' } },
  },

  { name: 'a variable that Data has', componentId: logger, from: 1, values: { message: 'Hi {{src.data.user.name}}' }, wired: { data: { user: { name: 'Ann' } } }, status: 'upgraded', gets: { message: 'Hi {{user.name}}' } },
  { name: 'only text', componentId: logger, from: 1, values: { message: 'Hi' }, wired: { data: 1 }, status: 'upgraded', gets: { message: 'Hi' } },
  { name: 'a name that is no step', componentId: logger, from: 1, values: { message: 'Hi {{user.name}}' }, wired: { data: 1 }, status: 'upgraded', gets: { message: 'Hi {{user.name}}' } },
  ...['{{src.other.x}}', '{{src.data}}', "{{src.data.a | default('x')}}", '{{now}}'].map((message): SavedStep => ({
    name: `the variable ${message}`,
    componentId: logger,
    from: 1,
    values: { message },
    wired: { data: { a: 1 }, other: { x: 1 } },
    status: 'decide',
    asks: { input: 'message', answer: { value: '{{a}}' }, gets: { message: '{{a}}' } },
  })),
  {
    name: 'a variable that Data has',
    componentId: 'core.template-render',
    from: 1,
    values: { template: 'Hi {{src.data.name}}' },
    wired: { data: { name: 'Ann' } },
    status: 'decide',
    asks: { input: 'template', proposed: 'Hi {{{name}}}', answer: { value: 'Hi {{{name}}}' }, gets: { template: 'Hi {{{name}}}' } },
  },
  {
    name: 'helpers, which version 1 did not know',
    componentId: 'core.template-render',
    from: 1,
    values: { template: '{{#each rows}}{{name}}{{/each}}' },
    wired: { data: { rows: [] } },
    status: 'upgraded',
    gets: { template: '{{#each rows}}{{name}}{{/each}}' },
  },

  ...(
    [
      ['mailchimp.mailchimp_add_subscriber', 2, { connectorInstanceId, listId: 'l', email: 'a@example.invalid' }],
      ['datadog.datadog_post_metric', 1, { connectorInstanceId, metric: 'm', points: [{ timestamp: 1, value: 2 }] }],
      ['datadog.datadog_create_event', 1, { connectorInstanceId, title: 't', text: 't' }],
    ] as const
  ).flatMap(([componentId, from, values]): SavedStep[] => [
    { name: 'tags', componentId, from, values: { ...values, tags: ['a', 'b'] }, status: 'upgraded', gets: { tagList: 'a, b', tags: undefined } },
    { name: 'a tag with a comma', componentId, from, values: { ...values, tags: ['a, b', 'c'] }, status: 'upgraded', gets: { tagList: '["a, b","c"]' } },
    { name: 'the empty list of the old field', componentId, from, values: { ...values, tags: [] }, status: 'upgraded', gets: { tagList: undefined } },
    { name: 'a wire into the tags', componentId, from, values, wired: { tags: ['a'] }, status: 'upgraded', gets: { tagList: '["a"]' } },
  ]),

  ...(
    [
      ['chartmogul.chartmogul_list_customers', 1, {}, 'page', 1, 2],
      ['eventbrite.eventbrite_list_attendees', 1, { eventId: '1' }, 'page', 1, 2],
      ['greenhouse.greenhouse_list_candidates', 1, {}, 'page', 1, 2],
      ['helpscout.helpscout_list_customers', 2, {}, 'page', 1, 2],
      ['orderful.orderful_list_connections', 1, {}, 'offset', 0, 100],
      ['orderful.orderful_list_transactions', 1, { limit: 10 }, 'offset', 0, 100],
      ['zuora.zuora_list_invoices', 1, {}, 'page', 1, 2],
    ] as const
  ).flatMap(([componentId, from, more, field, first, later]): SavedStep[] => [
    { name: `${field} ${first}, the start`, componentId, from, values: { connectorInstanceId, ...more, [field]: first }, status: 'upgraded', gets: { [field]: undefined } },
    { name: `${field} ${later}`, componentId, from, values: { connectorInstanceId, ...more, [field]: later }, status: 'review', asks: { input: field, answer: { keep: true }, gets: { [field]: undefined } } },
    { name: `a wire into ${field}`, componentId, from, values: { connectorInstanceId, ...more }, wired: { [field]: later }, status: 'review' },
  ]),
  ...(
    [
      ['linear.linear-add-comment', 2, { issueId: 'i', body: 'b' }],
      ['linear.linear-create-issue', 2, { teamId: 't', title: 't' }],
      ['linear.linear-get-issue', 2, { issueId: 'i' }],
      ['linear.linear-list-issues', 2, {}],
      ['linear.linear-list-teams', 2, {}],
      ['linear.linear-update-issue', 3, { issueId: 'i' }],
    ] as const
  ).map(([componentId, from, values]): SavedStep => ({ name: 'nothing of its own to move', componentId, from, values: { connectorInstanceId, ...values }, status: 'upgraded' })),
  { name: 'a search', componentId: 'onelogin.onelogin-list-users', from: 1, values: { connectorInstanceId, search: 'ann' }, status: 'review', asks: { input: 'search', answer: { keep: true }, gets: { search: undefined } } },
  { name: 'a page size, which Google refused', componentId: 'google.gads_search', from: 2, values: { connectorInstanceId, customerId: '1', query: 'q', pageSize: 5 }, status: 'upgraded', gets: { pageSize: undefined } },
  { name: 'a count', componentId: 'paypal.paypal-list-captures', from: 1, values: { connectorInstanceId, count: 5 }, status: 'review', asks: { input: 'captureId', answer: { value: 'c' }, gets: { captureId: 'c', count: undefined } } },
  { name: 'messages confirmed at once', componentId: 'rabbitmq.rabbitmq-get-messages', from: 1, values: { connectorInstanceId, queue: 'q', noAck: true }, status: 'upgraded', gets: { queue: 'q', noAck: undefined } },
  { name: 'a wire into the file', componentId: 'slack.slack_upload_file', from: 1, values: { connectorInstanceId }, wired: { file: FILE }, status: 'decide', asks: { input: 'file', answer: { keep: true }, gets: { file: FILE } } },
  {
    name: 'an address in the step',
    componentId: 'core.file-upload',
    from: 1,
    values: { url: 'https://a.invalid', authHeader: 'in-the-step' },
    wired: { file: FILE },
    status: 'decide',
    asks: { input: 'httpConnection', answer: { value: CONNECTION }, gets: { httpConnection: CONNECTION, authHeader: undefined } },
  },
  {
    name: 'a key and an address in the step',
    componentId: 'core.rag',
    from: 1,
    status: 'decide',
    wired: { llm: {} },
    values: { query: 'q', embeddingProvider: 'openai', embeddingApiKey: 'in-the-step', vectorProvider: 'pgvector', vectorStorePostgresConnection: CONNECTION, connectionString: 'left-over' },
    asks: { input: 'embeddingOpenaiCredential', answer: { value: CONNECTION }, gets: { embeddingOpenaiCredential: CONNECTION, embeddingApiKey: undefined, connectionString: undefined } },
  },

  {
    name: 'the old secret and a filter',
    componentId: slack,
    from: 1,
    values: { signingSecret: 'in-the-step', eventTypes: ['message'] },
    status: 'review',
    asks: { input: 'eventTypes', answer: { keep: true }, gets: { eventTypes: undefined, signingSecret: undefined } },
  },
  { name: 'every event', componentId: slack, from: 1, values: {}, status: 'upgraded', gets: {} },
  { name: 'the payload one level too deep', componentId: github, from: 2, values: { eventTypes: ['push'] }, status: 'upgraded', gets: { eventTypes: ['push'] } },

  { name: 'no choice of who gets mail', ...calendar, from: 1, status: 'upgraded', gets: { sendUpdates: 'externalOnly', attendees: 'a@example.invalid' } },
  { name: 'a choice of who gets mail', ...calendar, values: { ...calendar.values, sendUpdates: 'none' }, from: 2, status: 'upgraded', gets: { sendUpdates: 'none' } },

  { name: 'an amount', componentId: 'hubspot.hubspot_create_deal', from: 1, values: { connectorInstanceId, dealName: 'd', amount: 50000 }, status: 'upgraded', gets: { amount: '50000' } },
  { name: 'a wire into the amount', componentId: 'hubspot.hubspot_create_deal', from: 1, values: { connectorInstanceId, dealName: 'd' }, wired: { amount: '12.5' }, status: 'upgraded', gets: { amount: '12.5' } },

  {
    name: 'the model of version 1',
    ...generate,
    values: { ...generate.values, model: 'google/gemma-2-2b-it' },
    from: 1,
    status: 'decide',
    asks: {
      input: 'model',
      proposed: 'Qwen/Qwen3-4B-Instruct-2507',
      answer: { value: 'Qwen/Qwen3-4B-Instruct-2507' },
      gets: { model: 'Qwen/Qwen3-4B-Instruct-2507', temperature: '0.7', returnFullText: undefined },
    },
  },
  {
    name: 'no model, which was that of version 1',
    ...generate,
    from: 1,
    status: 'decide',
    asks: { input: 'model', proposed: 'Qwen/Qwen3-4B-Instruct-2507', answer: { value: 'org/chat' }, gets: { model: 'org/chat' } },
  },
  { name: 'a model of their own', ...generate, values: { ...generate.values, model: 'org/chat' }, from: 1, status: 'upgraded', gets: { model: 'org/chat', returnFullText: undefined } },

  { name: 'a value', ...deal, values: { ...deal.values, value: 1000 }, from: 1, status: 'upgraded', gets: { value: '1000' } },
  { name: 'a value of 0', ...deal, values: { ...deal.values, value: 0 }, from: 3, status: 'upgraded', gets: { value: '0' } },
  { name: 'an expression', ...deal, values: { ...deal.values, value: '{{src.currency}}00' }, wired: { currency: '12' }, from: 3, status: 'upgraded', gets: { value: '1200' } },
  { name: 'no value', ...deal, from: 3, status: 'upgraded', gets: { value: undefined, title: 'T' } },

  { name: 'a weight', ...rates, values: { ...rates.values, weightValue: 16 }, from: 1, status: 'upgraded', gets: { weightValue: '16' } },

  { name: 'one event type', componentId: zendesk, from: 1, values: { eventType: 'comment.created' }, status: 'upgraded', gets: { eventTypes: ['ticket.comment_added'], eventType: undefined } },
  { name: 'the names of version 2', componentId: zendesk, from: 2, values: { eventTypes: ['ticket.created', 'comment.created'] }, status: 'upgraded', gets: { eventTypes: ['ticket.created', 'ticket.comment_added'] } },
  {
    name: 'any change of a ticket',
    componentId: zendesk,
    from: 2,
    values: { eventTypes: ['ticket.updated', 'comment.created'] },
    status: 'upgraded',
    gets: { eventTypes: SUPPORTED_EVENT_TYPES.filter((type) => type !== 'ticket.created') },
  },
  { name: 'a name that nobody knows', componentId: zendesk, from: 2, values: { eventTypes: ['ticket.sold'] }, status: 'review' },
];

const position = { x: 0, y: 0 };

/** The step between one that brings values, and one that reads it by a wire and by an expression. */
export function savedGraph({ componentId, from, values, wired = {} }: SavedStep, output: string): UpgradableGraph {
  const edge = (source: string, sourceHandle: string, target: string, targetHandle: string): UpgradableEdge => ({ id: `${source}-${target}-${targetHandle}`, source, sourceHandle, target, targetHandle }) as UpgradableEdge;
  const step = {
    id: 'step',
    type: COMPONENT_NODE_TYPE,
    position,
    data: {
      componentId,
      componentVersion: from,
      ...Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)),
      errorPolicy: { onError: 'stop' },
      __sampleOutputs: [{ outputName: output, value: 1 }],
    },
  };
  const reader = { id: 'reader', type: COMPONENT_NODE_TYPE, position, data: { componentId: 'test.reader', componentVersion: 1, text: `got {{step.${output}}}` } };
  const source = { id: 'src', type: COMPONENT_NODE_TYPE, position, data: { componentId: 'test.source', componentVersion: 1 } };
  const inputs = Object.keys(wired);
  return {
    nodes: inputs.length > 0 ? [source, step, reader] : [step, reader],
    edges: [...inputs.map((input) => edge('src', input, 'step', input)), edge('step', output, 'reader', 'any')],
  };
}
