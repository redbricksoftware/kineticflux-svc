/** The saved steps of the runner's tests/upgrade/savedGraphs.ts, so that svc and a run are held to the same result (D122). Change both. */
import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';
import type { StepUpgrade, UpgradeDecision } from '@kineticflux/runner/upgrade';

const eventTypes = ALL_MANIFESTS.find(({ componentId }) => componentId === 'zendesk.zendesk_events_trigger')?.inputs.find(({ name }) => name === 'eventTypes');
const SUPPORTED_EVENT_TYPES = (eventTypes && 'options' in eventTypes ? eventTypes.options : []) as readonly string[];

type Values = Record<string, unknown>;

/** One step as an older version saved it. */
export interface SavedStep {
  name: string;
  componentId: string;
  from: number;
  values: Values;
  /** The inputs that get their value by a wire, and what it brings. */
  wired?: Values;
  status: Extract<StepUpgrade['status'], 'upgraded' | 'decide' | 'review'>;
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
const zendesk = 'zendesk.zendesk_events_trigger';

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
