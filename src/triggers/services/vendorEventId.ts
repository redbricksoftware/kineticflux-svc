import { createHash } from 'node:crypto';

type Json = Record<string, unknown>;
type EventIdOf = (body: Json, headers: Record<string, string>) => unknown;

const record = (value: unknown): Json => (value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {});
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.map(record) : []);

/** One id for several parts. None when a part that the event cannot be told apart without is missing. */
const joined = (parts: unknown[][]): string | null => (parts.length > 0 && parts.every((part) => part.every((id) => typeof id === 'string' || typeof id === 'number')) ? JSON.stringify(parts.map((part) => part.map(String))) : null);

const inBody =
  (name: string): EventIdOf =>
  (body) =>
    body[name];
const inHeader =
  (name: string): EventIdOf =>
  (_body, headers) =>
    headers[name];

/**
 * Where a vendor names the event it sends, so that sending it again is known as that. In the body, the parts
 * that count the attempts change with each one, so the hash of the body does not do.
 *
 * A wrong one here LOSES events, because all with the same id count as one: only what the documentation of the
 * vendor calls the id of the event may be here. Not here, because it names none: Calendly (says so), Airtable
 * and Zoom; or not clearly: monday.com (`triggerUuid` is in examples only) and Typeform (`event_id` is
 * "unique ID for the webhook", and the id of a submission is the same for its partial responses).
 * Slack and Zendesk have an address and a memory of their own.
 */
const EVENT_ID_OF: ReadonlyMap<string, EventIdOf> = new Map<string, EventIdOf>([
  // "MessageID from message queue", beside the message with its events, so it is of all of them. From the document
  // of ADP of October 2025 (see vendorAnswer.ts), not tried with ADP. (svc-1025-01)
  ['adp.adp_trigger', (body) => shortText(record(body['meta'])['messageId'])],
  // "Use {{webhook_id}}:{{history_item_id}} as an idempotency key." Two event types can come from one item.
  ['clickup.clickup_events_trigger', (body) => joined(list(body['history_items']).map((item) => [body['webhook_id'], body['event'], item['id']]))],
  ['github.github_webhook_trigger', inHeader('x-github-delivery')],
  ['gitlab.gitlab_webhook_trigger', (_body, headers) => headers['webhook-id'] ?? headers['idempotency-key']],
  // A batch. `eventId` alone "is not guaranteed to be unique".
  ['hubspot.hubspot_events_trigger', (body) => joined(list(body['events']).map((event) => [event['eventId'], event['subscriptionId'], event['objectId'], event['occurredAt']]))],
  ['intercom.intercom_events_trigger', inBody('id')],
  ['jira.jira_webhook_trigger', inHeader('x-atlassian-webhook-identifier')],
  ['linear.linear_webhook_trigger', inHeader('linear-delivery')],
  ['notion.notion_webhook_trigger', inBody('id')],
  // Not X-Shopify-Event-Id: several topics of one change of a shop have the same.
  ['shopify.shopify_events_trigger', inHeader('x-shopify-webhook-id')],
  ['stripe.stripe_events_trigger', inBody('id')],
  // The status of a message has the id of the message.
  [
    'whatsapp.whatsapp_messages_trigger',
    (body) => {
      const values = list(body['entry']).flatMap((entry) => list(entry['changes']).map((change) => record(change['value'])));
      return joined(values.flatMap((value) => [...list(value['messages']).map((message) => ['message', message['id']]), ...list(value['statuses']).map((status) => ['status', status['id'], status['status']])]));
    },
  ],
]);

/** What a text of a sender may look like in a column with an index. */
const PLAIN = /^[\x21-\x7e]{1,128}$/;

/** Null for another one: `bodyHashWithoutAttempt` then knows the repeat. */
const shortText = (id: unknown): string | null => (typeof id === 'string' && PLAIN.test(id) ? id : null);

/** What ADP writes in `meta` for each attempt anew. */
const OF_THE_ATTEMPT = ['attempts', 'webhookAuditTrailID', 'messageSentTime'];

/**
 * For an ADP event without an id: the hash of the body without what is another at each attempt, so that sending
 * it again counts as the same body. Null for another vendor, or when nothing in it is of the attempt. (svc-1025-01)
 */
export function bodyHashWithoutAttempt(componentId: unknown, body: unknown): string | null {
  const meta = record(record(body)['meta']);
  if (componentId !== 'adp.adp_trigger' || !OF_THE_ATTEMPT.some((name) => name in meta)) return null;
  const rest = Object.fromEntries(Object.entries(meta).filter(([name]) => !OF_THE_ATTEMPT.includes(name)));
  return createHash('sha256')
    .update(JSON.stringify({ ...record(body), meta: rest }))
    .digest('hex');
}

/**
 * The id that the vendor gives an event, the same each time it is sent. Null when there is none. Only for a
 * verified request: an id in a header is not signed, but who sends one has a signed body, whose own repeat
 * the replay guard knows.
 */
export function vendorEventIdOf(componentId: unknown, body: unknown, headers: Record<string, string>): string | null {
  const eventIdOf = typeof componentId === 'string' ? EVENT_ID_OF.get(componentId) : undefined;
  const id = eventIdOf?.(Array.isArray(body) ? { events: body } : record(body), headers);
  if (typeof id !== 'string' || id === '') return null;
  return PLAIN.test(id) ? id : createHash('sha256').update(id).digest('hex');
}
