/**
 * Return a plain object holding only the own enumerable keys of `source` whose
 * value is not `undefined`.
 *
 * ── Why this exists ────────────────────────────────────────────────────────
 *
 * A class-validator DTO that reaches a service through Nest's global
 * `ValidationPipe` (`transform: true`) is a CLASS INSTANCE, not the JSON the
 * client sent. shared-dto compiles at `target: ES2022`, so
 * `useDefineForClassFields` is on and every declared property — including the
 * ones the client omitted — is DEFINED as an own key valued `undefined` at
 * construction:
 *
 *   PATCH { "config": { "eventTypes": ["message"] } }
 *     → new WebhookTriggerConfigDTO() has own keys
 *       signatureStrategy, signatureHeader, timestampHeader, replayWindowSeconds,
 *       maxBodyBytes, vendor, eventTypes, captureBody, sessionKeyStrategy
 *       — eight of them undefined.
 *
 * Spreading that instance over a stored blob therefore does not "patch" it, it
 * OVERWRITES every declared field with `undefined`; `JSON.stringify` then drops
 * those keys on the way into the jsonb column, so the stored config loses
 * everything the client did not resend. `{ ...stored, ...dto }` reads like a
 * merge and behaves like a replace.
 *
 * ── Why not `exposeUnsetFields: false` ─────────────────────────────────────
 *
 * class-transformer's `exposeUnsetFields` option only suppresses the
 * ASSIGNMENT `newValue[key] = finalValue` inside `TransformOperationExecutor`.
 * The undefined keys here come from `new TargetClass()` — the class-field
 * definitions — which run before that loop and are untouched by the option.
 * Verified against the installed class-transformer 0.5.1: `Object.keys()` of a
 * `plainToInstance(WebhookTriggerConfigDTO, { eventTypes: ['x'] }, {
 * exposeUnsetFields: false })` still lists all nine declared properties. The
 * option is not a fix for this; stripping at the merge is.
 *
 * ── Contract ───────────────────────────────────────────────────────────────
 *
 * SHALLOW by design. The hazard is class-field materialisation, which happens
 * only on `@Type(() => SomeDTO)`-annotated levels; a nested plain object comes
 * straight from `JSON.parse` and cannot hold `undefined` at all (JSON has no
 * such literal). A nested DTO-typed child needs its own call at its own merge
 * site. Recursing here would also clone nested values, silently changing object
 * identity for callers that rely on it.
 *
 * `null` is PRESERVED. undefined means "the client did not send this field";
 * null means "the client sent this field, set it to null" — an intentional
 * clear, which several config fields treat as meaningful (a webhook trigger's
 * `timestampHeader: null` disables the replay-timestamp check). Collapsing the
 * two would make an explicit clear unexpressible through the API.
 */
export function omitUndefined<T extends object>(source: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [key, value] of Object.entries(source) as [keyof T, T[keyof T]][]) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}
