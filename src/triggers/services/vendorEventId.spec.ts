import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';
import { bodyHashWithoutAttempt, vendorEventIdOf } from './vendorEventId.js';

const idOf = (componentId: string, body: unknown, headers: Record<string, string> = {}) => vendorEventIdOf(componentId, body, headers);
const whatsapp = (value: object) => ({ object: 'whatsapp_business_account', entry: [{ id: '1', changes: [{ field: 'messages', value }] }] });

describe('vendorEventIdOf (svc-1007-01)', () => {
  // [component, first attempt, another attempt of the same event, another event]
  const hubspot = (attemptNumber: number, objectId = 7) => [{ eventId: 1, subscriptionId: 2, portalId: 3, objectId, occurredAt: 1_700_000_000_000, attemptNumber }];
  const clickup = (item: string, event = 'taskUpdated') => ({ event, webhook_id: 'w1', task_id: 't1', history_items: [{ id: item }] });
  it.each<[string, unknown, unknown, unknown]>([
    ['adp.adp_trigger', { meta: { messageId: '0x:41', attempts: 1 } }, { meta: { messageId: '0x:41', attempts: 2 } }, { meta: { messageId: '0x:42', attempts: 1 } }],
    ['stripe.stripe_events_trigger', { id: 'evt_1', pending_webhooks: 2 }, { id: 'evt_1', pending_webhooks: 1 }, { id: 'evt_2', pending_webhooks: 1 }],
    ['notion.notion_webhook_trigger', { id: 'n1', attempt_number: 1 }, { id: 'n1', attempt_number: 2 }, { id: 'n2', attempt_number: 1 }],
    ['intercom.intercom_events_trigger', { id: 'notif_1', delivery_attempts: 1 }, { id: 'notif_1', delivery_attempts: 2 }, { id: 'notif_2' }],
    ['hubspot.hubspot_events_trigger', hubspot(0), hubspot(3), hubspot(0, 8)],
    ['clickup.clickup_events_trigger', clickup('h1'), { ...clickup('h1'), x: 1 }, clickup('h2')],
    ['clickup.clickup_events_trigger', clickup('h1'), clickup('h1'), clickup('h1', 'taskStatusUpdated')],
    ['whatsapp.whatsapp_messages_trigger', whatsapp({ messages: [{ id: 'wamid.1' }] }), whatsapp({ messages: [{ id: 'wamid.1' }], x: 1 }), whatsapp({ messages: [{ id: 'wamid.2' }] })],
    ['whatsapp.whatsapp_messages_trigger', whatsapp({ statuses: [{ id: 'wamid.1', status: 'sent' }] }), whatsapp({ statuses: [{ id: 'wamid.1', status: 'sent' }] }), whatsapp({ statuses: [{ id: 'wamid.1', status: 'read' }] })],
  ])('%s: the same for each attempt, another for another event', (componentId, first, again, other) => {
    const id = idOf(componentId, first);
    expect(id).toMatch(/^[\x21-\x7e]{1,128}$/);
    expect(idOf(componentId, again)).toBe(id);
    expect(idOf(componentId, other)).not.toBe(id);
    expect(idOf(componentId, Array.isArray(first) ? [{}] : {})).toBeNull();
  });

  it.each([
    ['github.github_webhook_trigger', 'x-github-delivery'],
    ['gitlab.gitlab_webhook_trigger', 'webhook-id'],
    ['gitlab.gitlab_webhook_trigger', 'idempotency-key'],
    ['jira.jira_webhook_trigger', 'x-atlassian-webhook-identifier'],
    ['linear.linear_webhook_trigger', 'linear-delivery'],
    ['shopify.shopify_events_trigger', 'x-shopify-webhook-id'],
  ])('%s: the header %s', (componentId, header) => {
    expect(idOf(componentId, { id: 'of the object' }, { [header]: 'd-1' })).toBe('d-1');
    expect(idOf(componentId, { id: 'of the object' })).toBeNull();
  });

  it('is a short text that the database takes, whatever the sender writes', () => {
    for (const id of ['x'.repeat(5_000), 'a\u0000b', 'ä']) expect(idOf('stripe.stripe_events_trigger', { id })).toMatch(/^[0-9a-f]{64}$/);
    for (const id of ['', 7, null, {}, ['evt_1']]) expect(idOf('stripe.stripe_events_trigger', { id })).toBeNull();
  });

  it('an ADP event without a short id is known by its body, without what changes with each attempt (svc-1025-01)', () => {
    const adp = (meta: object, eventID = 'e1') => ({ meta: { orgID: 'o', ...meta }, message: { events: [{ eventID }] } });
    const hash = (body: unknown, componentId = 'adp.adp_trigger') => bodyHashWithoutAttempt(componentId, body);
    for (const messageId of [undefined, '', 7, 'x'.repeat(129), 'a b']) expect(idOf('adp.adp_trigger', adp({ messageId }))).toBeNull();
    const first = hash(adp({ attempts: 1, webhookAuditTrailID: 'a_1', messageSentTime: '1' }));
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(hash(adp({ attempts: 2, webhookAuditTrailID: 'a_2', messageSentTime: '2' }))).toBe(first);
    expect(hash(adp({ attempts: 1 }, 'e2'))).not.toBe(first);
    expect(hash(adp({ attempts: 1, orgID: 'p' }))).not.toBe(first);
    for (const body of [adp({}), { events: [] }, [], null, { meta: 'x' }]) expect(hash(body)).toBeNull();
    expect(hash(adp({ attempts: 1 }), 'stripe.stripe_events_trigger')).toBeNull();
  });

  it('no trigger has none by oversight', () => {
    const withoutId = ALL_MANIFESTS.filter((m) => m.webhookSignature)
      .map((m) => m.componentId)
      .filter((id) => {
        const headers = Object.fromEntries(['x-github-delivery', 'webhook-id', 'x-atlassian-webhook-identifier', 'linear-delivery', 'x-shopify-webhook-id'].map((h) => [h, 'd']));
        const body = { id: 'a', event_id: 'a', event: { triggerUuid: 'a' }, webhook_id: 'a', history_items: [{ id: 'a' }], ...whatsapp({ messages: [{ id: 'a' }] }), meta: { messageId: 'a' } };
        return idOf(id, id.startsWith('hubspot') ? hubspot(0) : id.startsWith('clickup') ? clickup('a') : body, headers) === null;
      });
    expect(withoutId.sort()).toEqual([
      'airtable.airtable_webhook_trigger',
      'calendly.calendly_events_trigger',
      'generic.webhook_trigger',
      'monday.monday_webhook_trigger',
      'slack.slack_chat_trigger',
      'slack.slack_events_trigger',
      'typeform.typeform_webhook_trigger',
      'zendesk.zendesk_events_trigger',
      'zoom.zoom_events_trigger',
    ]);
  });
});
