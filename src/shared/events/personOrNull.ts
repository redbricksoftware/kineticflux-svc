/** What a uuid column takes. */
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/**
 * For the actor of an event. Some callers name a part of the system, such as
 * 'system-oauth-refresh', where a user id is asked for: that is no person. (svc-969-01)
 */
export const personOrNull = (actor: unknown): string | null => (typeof actor === 'string' && UUID.test(actor) ? actor : null);
