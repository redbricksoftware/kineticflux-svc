import { ForbiddenException, HttpException } from '@nestjs/common';
import type { AssistToolContext } from '../types.js';

// Shared server-side resolution of `{ variableName }` credential references into
// real plaintext, used by the Assist credential tools (create_connector_instance,
// test_credentials).
//
// WHY THIS EXISTS: the model collects secrets via request_user_input(kind:secret),
// which mints a SecretRef and hands the model back ONLY a `{ variableName: 'KF_VAR_*' }`
// reference — never the raw value. But the connector envelope stored in Vault, and the
// credential test adapter, both need the REAL plaintext (clientSecret string, PEM blocks,
// …). The runtime resolvers (adpProxy.service / connectorInstanceInternal.service) read
// the envelope with a strict `typeof value === 'string'` check and throw on a
// `{ variableName }` object, and validateCredsShape rejects non-string creds before
// storage. So the references MUST be dereferenced server-side BEFORE validation/storage.
// This module does exactly that — on the trusted server, the plaintext never returns to
// the model.

/** Body code of the refusal below, as for a secret that is linked to a connection. */
export const SECRET_MANAGE_REQUIRED = 'SECRET_MANAGE_REQUIRED';

/** The refusal as the result of a tool, undefined for any other error. */
export function secretRefused(err: unknown): { error: true; code: string; message: string } | undefined {
  const isRefusal = err instanceof HttpException && (err.getResponse() as { code?: unknown }).code === SECRET_MANAGE_REQUIRED;
  return isRefusal ? { error: true, code: SECRET_MANAGE_REQUIRED, message: err.message } : undefined;
}

export interface VariableRefResolverLike {
  /** Resolve a `KF_VAR_*` variable name to its plaintext value, org-scoped. */
  resolveByVariableName(organizationId: string, variableName: string): Promise<string>;
}

export interface VariableRef {
  variableName: string;
}

/**
 * True only for an object of EXACTLY the shape `{ variableName: string }`. The
 * single-key requirement keeps a raw credential object that merely happens to carry a
 * `variableName` field from being mistaken for a reference.
 */
export function isVariableRef(value: unknown): value is VariableRef {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && typeof (value as { variableName?: unknown }).variableName === 'string' && Object.keys(value).length === 1;
}

/**
 * Shallow-resolves any `{ variableName }` reference values in a flat credentials
 * record into real plaintext. Non-reference values (raw strings/numbers — e.g. a
 * non-secret `tokenUrl` or SFTP `port`) pass through unchanged.
 *
 * The walk is intentionally shallow: credential records are flat `key → value | ref`
 * maps (ADP: clientId, clientSecret, certificatePem, privateKeyPem; S3: accessKeyId,
 * secretAccessKey; …), so a nested reference is outside the contract and left as-is.
 *
 * Whoever enters the address of a connection gets what is sent there. So a secret of
 * somebody else takes SECRET_MANAGE, whether or not it exists (svc-994-01).
 */
export async function resolveCredsRefs(ctx: Pick<AssistToolContext, 'organizationId' | 'maySendSecret'>, creds: Record<string, unknown>, resolver: VariableRefResolverLike): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const assertMaySend = async ({ variableName }: VariableRef): Promise<void> => {
    if (await ctx.maySendSecret?.(variableName)) return;
    throw new ForbiddenException({ code: SECRET_MANAGE_REQUIRED, message: 'To use a stored secret for a connection, the user also needs SECRET_MANAGE. Without it they can enter the credentials themselves: ask with request_user_input (kind: secret).' });
  };
  for (const [key, value] of Object.entries(creds)) {
    if (!isVariableRef(value)) {
      out[key] = value;
      continue;
    }
    await assertMaySend(value);
    out[key] = await resolver.resolveByVariableName(ctx.organizationId, value.variableName);
    // The right can be for one value only, and somebody may have stored another one just before it was read.
    await assertMaySend(value);
  }
  return out;
}
