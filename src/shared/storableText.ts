/**
 * Text that a Postgres `jsonb` column refuses: a NUL character, or half of a
 * surrogate pair. Both are valid in JavaScript and in JSON.
 */
const NOT_STORABLE_TEXT = /[\0\p{Surrogate}]/gu;

const clean = (text: string): string => text.replace(NOT_STORABLE_TEXT, '\uFFFD');

/**
 * A copy of parsed JSON in which U+FFFD takes the place of every character that
 * `jsonb` refuses. The same as `withStorableText` of the cloud runner.
 */
export function withStorableText<T>(value: T): T {
  if (typeof value === 'string') return clean(value) as T;
  if (Array.isArray(value)) return (value as unknown[]).map((item) => withStorableText(item)) as T;
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [clean(key), withStorableText<unknown>(item)])) as T;
}
