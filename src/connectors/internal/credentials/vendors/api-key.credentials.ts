import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { CredentialSchemaDTO } from '@kineticflux/shared-dto';
import type { MaterialiseContext, MaterialiserEntry } from '../context.js';

/**
 * Resolved credential payload for a vendor ConnectorInstance whose authType is
 * the generic `API_KEY` (Stripe, HubSpot, Datadog, BambooHR, ServiceNow, …).
 *
 * SVC-BUG-319: this arm historically returned ONLY `{ apiKey }`, which silently
 * DROPPED every other field of a multi-field API_KEY vendor. `testInstance`
 * builds the full merged credsJson and passes (create ✅ + Test ✅), but the
 * runner only ever received `{ apiKey }`, so 44% of the GA API_KEY catalog was
 * dead-at-run:
 *   - 34 HARD-400 vendors have no `apiKey` field at all (servicenow's
 *     instance/username/password, box, docusign, auth0, …) → the old arm threw.
 *   - 16 SOFT-break vendors carry `apiKey` but their extra required field was
 *     dropped (datadog's site/appKey, bamboohr's subdomain, …) → the runner
 *     built a client with undefined fields → CONNECTOR_AUTH_FAILED.
 *
 * The arm is now SCHEMA-DRIVEN: it reconstructs the full credential set from the
 * vendor's registered credential schema — non-secret fields from
 * `instance.metadata`, secret fields from the decrypted Vault payload
 * (`parsed`), Vault winning on collision — and returns every schema field as
 * `creds`. The runner's catch-all pass-through resolver arm forwards `creds`
 * verbatim and each component casts it to its own shape, so no per-vendor svc
 * arm is required. Dedicated vendor arms (connectwise, trello, …) still take
 * precedence via `resolveMaterialiserFrom`.
 *
 * `creds` is therefore an arbitrary-keyed record of the vendor's schema fields
 * (not a fixed `{ apiKey }`). The runner-facing resolved-credentials response is
 * a plain object (Swagger-documented, not class-validated), so the widened shape
 * flows through without response-side validation.
 */
export type ResolvedApiKeyCredentials = Record<string, unknown>;

/**
 * Legacy single-`apiKey` extraction. Used ONLY as a fallback when the vendor has
 * no registered credential schema (e.g. `vendor` undefined, or an unregistered
 * vendor) — every GA API_KEY vendor has a schema, so the schema-driven path is
 * the norm. Preserves the historical behavior so single-field vendors that lack
 * a schema never regress.
 */
function materialiseSingleApiKey(connectorInstanceId: string, parsed: Record<string, unknown>): ResolvedApiKeyCredentials {
  const apiKey = parsed.apiKey;
  if (typeof apiKey !== 'string' || !apiKey) {
    throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} is missing apiKey`);
  }
  return { apiKey };
}

/**
 * Mirror of the connector registry's `requiredWhen` evaluator: a `string`
 * `equals` is normalised to a single-element array and the sibling value is
 * compared by strict equality against any element. Returns `false` when the
 * sibling value isn't a string (the schema only permits string-typed
 * discriminators).
 */
function matchesRequiredWhen(siblingValue: unknown, equals: string | string[]): boolean {
  if (typeof siblingValue !== 'string') return false;
  const choices = Array.isArray(equals) ? equals : [equals];
  return choices.includes(siblingValue);
}

/**
 * Reconstruct the full credential field-set for a schema-registered API_KEY
 * vendor. Merges non-secret instance metadata with the Vault-resolved secret
 * fields (Vault wins on any key collision), keeps ONLY schema-declared fields
 * (unknown keys are dropped per the schema's closed field policy), then
 * validates every (conditionally-)required field is present and correctly typed.
 *
 * A genuinely-missing required field throws a typed BadRequestException so it
 * surfaces as a clear resolve failure rather than a silent `undefined` reaching
 * the runner at build time.
 */
function materialiseSchemaDriven(connectorInstanceId: string, schema: CredentialSchemaDTO, metadata: Record<string, unknown>, parsed: Record<string, unknown>): ResolvedApiKeyCredentials {
  // Vault (secret) fields win over non-secret metadata on collision.
  const merged: Record<string, unknown> = { ...metadata, ...parsed };

  // Keep only schema-declared fields that carry a value — stray metadata/vault
  // entries not in the schema are dropped.
  const creds: Record<string, unknown> = {};
  for (const field of schema.fields) {
    const value = merged[field.key];
    if (value !== undefined && value !== null && value !== '') {
      creds[field.key] = value;
    }
  }

  // Validate required-ness (requiredWhen-aware) + primitive kind — mirrors the
  // registry's create-path shape gate so a run can't start with a missing or
  // mistyped credential field.
  const errors: string[] = [];
  for (const field of schema.fields) {
    const value = creds[field.key];
    // A field with `requiredWhen` is required only when its discriminator (read
    // from the merged set, since a discriminator may be non-secret metadata)
    // currently matches; otherwise the static `required` flag applies.
    const isRequired = field.requiredWhen ? matchesRequiredWhen(merged[field.requiredWhen.fieldKey], field.requiredWhen.equals) : field.required;
    if (value === undefined) {
      if (isRequired) errors.push(`'${field.key}' is required`);
      continue;
    }
    const expected = field.type === 'number' ? 'number' : 'string';
    if (typeof value !== expected) errors.push(`'${field.key}' must be a ${expected}`);
  }
  if (errors.length > 0) {
    throw new BadRequestException(`Vault secret for ConnectorInstance ${connectorInstanceId} (vendor '${schema.vendor}') is missing or malformed credential fields: ${errors.join('; ')}`);
  }

  return creds;
}

function materialiseApiKey(ctx: MaterialiseContext): ResolvedApiKeyCredentials {
  const { connectorInstanceId, instance, parsed, vendor, deps } = ctx;
  // `tryGetSchema` returns null for an unregistered vendor (or when vendor is
  // undefined) — fall back to the legacy single-apiKey extraction so nothing
  // regresses. The build-time coverage gate (scripts/check-materialiser-coverage.mjs)
  // ensures every GA multi-field API_KEY vendor DOES have a registered schema,
  // so it takes the schema-driven path below.
  const schema = vendor ? deps.connectorRegistry.tryGetSchema(vendor) : null;
  if (!schema) {
    return materialiseSingleApiKey(connectorInstanceId, parsed);
  }
  const metadata = instance.metadata ?? {};
  return materialiseSchemaDriven(connectorInstanceId, schema, metadata, parsed);
}

export const apiKeyEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.API_KEY,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.API_KEY, creds: materialiseApiKey(ctx) }),
  },
];
