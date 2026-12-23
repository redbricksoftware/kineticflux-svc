/**
 * What a vendor wants to read when it has delivered an event, by component. Only for an event that is safe with
 * us, that we have already, or that the author did not select. Anything else is an error, so that it comes again.
 *
 * ADP takes any other answer for a failure and sends the event up to 20 times more, says its document of
 * October 2025. Not tried with ADP. (svc-1025-01)
 * https://marketplace-cdn.adp.com/dev-portal/pdf/Webhooks
 */
const ANSWER_OF: ReadonlyMap<string, () => object> = new Map([['adp.adp_trigger', () => ({ status: 'success', timestamp: `${new Date().toISOString().slice(0, 19)}Z` })]]);

/** Null for a vendor that only looks at the status. */
export function vendorAnswerOf(componentId: unknown): object | null {
  return typeof componentId === 'string' ? (ANSWER_OF.get(componentId)?.() ?? null) : null;
}

/**
 * Whether this is an event whose type nobody can read here, so that `not selected` would be a guess, and
 * `success` would lose it for good. ADP keeps it for five days and sends it again. A message without any part
 * of an event, such as `{}`, is taken for the one with which ADP tests the address.
 */
export function isUnreadableEvent(componentId: unknown, body: object, eventType: string | null): boolean {
  return componentId === 'adp.adp_trigger' && eventType === null && ['meta', 'message', 'events'].some((name) => name in body);
}

/** How many events an ADP message holds. The filter and the trigger look at the first only, as ADP's document shows no other case. */
export function adpEventCount(componentId: unknown, body: object): number {
  if (componentId !== 'adp.adp_trigger') return 0;
  const { events, message } = body as { events?: unknown; message?: { events?: unknown } | null };
  return Math.max(...[events, message?.events].map((list) => (Array.isArray(list) ? list.length : 0)));
}
