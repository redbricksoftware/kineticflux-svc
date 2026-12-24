import type { CredentialFieldDTO, CredentialSchemaDTO } from '@kineticflux/shared-dto/connectors/credential-schema.dto';

/**
 * Is this `credsJsonPatch` value the caller asking to CLEAR the field?
 *
 * A patch is a partial overlay, so "absent key" already means "leave alone" —
 * there has to be a distinct wire expression for "remove what is stored". Two
 * are accepted:
 *
 *   - `''`   — what the web credential modal ships today (it holds every field
 *              as a string, so a cleared input IS the empty string).
 *   - `null` — the honest JSON expression of "no value", for API callers.
 *
 * `undefined` is deliberately NOT a removal: JSON cannot carry it, so its only
 * source is a caller bug, and the type check in `validateMetadataPatch` should
 * keep saying so.
 *
 * Empty string is safe to overload as the sentinel because svc already treats
 * `''` as "absent" everywhere it evaluates required-ness
 * (`validateCredsViaSchema`, `ConnectorRegistryService.validateFieldsShape`,
 * `requireFieldFromMerged`) — there is no field type for which `''` is a
 * meaningful stored value.
 */
export function isCredsFieldRemoval(value: unknown): value is '' | null {
  return value === '' || value === null;
}

/**
 * Evaluates a `requiredWhen` rule against the sibling field's current value.
 * Matches the modal's runtime behaviour: a string `equals` is normalised to a
 * single-element array and the sibling value is compared by strict equality
 * against any element. Returns `false` when the sibling value isn't a string
 * (the schema only permits string-typed discriminators today — `select` etc.).
 *
 * Single implementation on purpose. This predicate decides whether a field may
 * be cleared (here), whether a credential-test payload is complete
 * (`ConnectorRegistryService.validateFieldsShape`), whether a saved credsJson
 * is complete (`CredentialValidationService.validateCredsViaSchema`) and
 * whether a resolved envelope is complete (`materialiseSchemaDriven`). Those
 * four used to carry four copies; a divergence between them means a field that
 * one path says is clearable and another says is required.
 */
export function matchesRequiredWhen(siblingValue: unknown, equals: string | string[]): boolean {
  if (typeof siblingValue !== 'string') return false;
  const choices = Array.isArray(equals) ? equals : [equals];
  return choices.includes(siblingValue);
}

/**
 * Is `field` required given `view` (the credential field-set it is being
 * evaluated against)? A `requiredWhen` descriptor REPLACES the static
 * `required` flag rather than adding to it — the DTO documents conditional
 * fields as `required: false` plus a descriptor.
 */
export function isFieldEffectivelyRequired(field: CredentialFieldDTO, view: Record<string, unknown>): boolean {
  if (field.requiredWhen === undefined) return field.required;
  return matchesRequiredWhen(view[field.requiredWhen.fieldKey], field.requiredWhen.equals);
}

/**
 * Overlay `patch` onto `base`, honouring the removal sentinel: a key whose
 * patched value is `''`/`null` is DELETED from the result rather than stored.
 *
 * Deletion, not a normalised empty value, is what makes a removal round-trip.
 * Storing `''` in a `number` field's slot brick the credential at RESOLVE
 * time, not just at save time — e.g. `materialiseRedisConnection` does
 * `parseInt(String(db))`, so a stored `db: ''` yields NaN and throws
 * "db must be a number between 0 and 15" on every run of every flow using the
 * instance. With the key gone, the same code takes its documented default.
 * String-typed fields land on the same rule so there is ONE contract:
 * `requireFieldFromMerged` / `readMetadataString` already treat absent and
 * `''` alike, so nothing downstream sees a difference for them.
 *
 * Undeclared keys are removed too when they carry the sentinel — the caller's
 * unknown-key gate decides whether an undeclared key is an error at all, and a
 * removal can only ever delete junk.
 */
export function mergeCredsPatch(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (isCredsFieldRemoval(value)) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

/**
 * `creds` without the fields of a way to sign in that is not chosen, such as the old access token of Box
 * beside its client credentials: they stay in the vault otherwise, and can still be used (runner-044-01).
 *
 * `supplied` is what the caller sends now. Of that, a field is only left out when the caller chooses the way
 * in the same request. Nothing is left out while the chosen way is not complete, or none is known: then the
 * rest can be what works. `choices` holds the chosen ways, if not `creds`.
 */
export function withoutUnchosenFields(schema: CredentialSchemaDTO | null, creds: Record<string, unknown>, supplied: Record<string, unknown>, choices = creds): Record<string, unknown> {
  const has = (from: Record<string, unknown>, key: string): boolean => from[key] !== undefined && !isCredsFieldRemoval(from[key]);
  const isUnchosen = (field: CredentialFieldDTO): boolean => {
    const rule = field.requiredWhen;
    if (rule === undefined || isFieldEffectivelyRequired(field, choices)) return false;
    if (has(supplied, field.key) && !has(supplied, rule.fieldKey)) return false;
    const chosen = schema?.fields.filter((f) => f.requiredWhen?.fieldKey === rule.fieldKey && isFieldEffectivelyRequired(f, choices)) ?? [];
    return chosen.length > 0 && chosen.every((f) => has(creds, f.key));
  };
  const unchosen = new Set(schema?.fields.filter(isUnchosen).map((f) => f.key));
  return Object.fromEntries(Object.entries(creds).filter(([key]) => !unchosen.has(key)));
}

/**
 * Validation rows for removals the schema does not permit: a field that is
 * still (conditionally) required after the patch is applied cannot be cleared.
 *
 * Required-ness is evaluated against the POST-patch view so a `requiredWhen`
 * discriminator that the same patch changes is read at its new value. On the
 * fast path a patch touching a discriminator is routed to the rotate arm
 * before this runs, so in practice the discriminator is whatever is stored.
 *
 * Returns rows rather than throwing so the caller can report them alongside
 * its own unknown-key / type rows in a single 400.
 */
export function collectRemovalErrors(schema: CredentialSchemaDTO, current: Record<string, unknown>, patch: Record<string, unknown>): Array<{ property: string; constraints: Record<string, string> }> {
  const removedKeys = Object.entries(patch)
    .filter(([, value]) => isCredsFieldRemoval(value))
    .map(([key]) => key);
  if (removedKeys.length === 0) return [];

  const view = mergeCredsPatch(current, patch);
  const errors: Array<{ property: string; constraints: Record<string, string> }> = [];
  for (const key of removedKeys) {
    const field = schema.fields.find((f) => f.key === key);
    // Undeclared key: the caller's unknown-key gate owns the error message.
    if (!field) continue;
    if (isFieldEffectivelyRequired(field, view)) {
      errors.push({ property: key, constraints: { required: `'${key}' is required and cannot be cleared` } });
    }
  }
  return errors;
}
