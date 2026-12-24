/** The saved steps of the runner's tests/upgrade/savedGraphs.ts, so that svc and a run are held to the same result (D122). Change both. */
import { COMPONENT_NODE_TYPE } from '@kineticflux/shared-dto';
import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';
import type { UpgradableEdge, UpgradableGraph, UpgradeDecision, UpgradeStatus } from '@kineticflux/runner/upgrade';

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
  status: Extract<UpgradeStatus, 'upgraded' | 'decide' | 'review'>;
  /** With `upgraded`: what `build` gets of these fields; `undefined` is "nothing". */
  gets?: Values;
  /** With `decide`: what a person is asked, and what `build` gets with the answer. */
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
const zendesk = 'zendesk.zendesk_events_trigger';

/** For each migrator at least one; tests/upgrade/savedGraphs.test.ts fails for one without. */
export const SAVED_STEPS: readonly SavedStep[] = [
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
  { name: 'nothing of their own', componentId: llm, from: 2, values: {}, status: 'upgraded', gets: { modelSource: 'KF_TIER' } },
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
    // Without the question the live step would run with the managed models.
    name: 'a connection of their own, and a model that is gone',
    componentId: llm,
    from: 2,
    values: { anthropicCredential: CONNECTION, model: 'claude-gone' },
    status: 'decide',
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
