import { adpEventCount } from './vendorAnswer.js';

it('counts the events of an ADP message, wherever they are (svc-1025-01)', () => {
  const count = (body: object, componentId = 'adp.adp_trigger') => adpEventCount(componentId, body);
  expect(count({ message: { events: [{}, {}] } })).toBe(2);
  expect(count({ events: [{}, {}, {}] })).toBe(3);
  for (const body of [{}, { message: null }, { events: 'ab' }]) expect(count(body)).toBe(0);
  expect(count({ events: [{}, {}] }, 'stripe.stripe_events_trigger')).toBe(0);
});
