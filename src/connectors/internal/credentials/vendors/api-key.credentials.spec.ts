import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import type { CredentialSchemaDTO } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { RenewingMaterialiseContext } from '../context.js';
import type { ResolvedConnectorCredentialsEnvelope } from '../envelope.js';
import { apiKeyEntries } from './api-key.credentials.js';

/**
 * SVC-BUG-319: the generic API_KEY materialiser is schema-driven — it must
 * reconstruct the FULL credential field-set (non-secret metadata + Vault
 * secrets, Vault winning), not just `{ apiKey }`.
 */

const INSTANCE_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

const entry = apiKeyEntries[0];

/** The generic arm is synchronous; narrow away the `| Promise<…>` union member. */
function materialise(ctx: RenewingMaterialiseContext): ResolvedConnectorCredentialsEnvelope {
  return entry.materialise(ctx) as ResolvedConnectorCredentialsEnvelope;
}

function schemaOf(vendor: string, fields: CredentialSchemaDTO['fields']): CredentialSchemaDTO {
  return { vendor, testable: true, fields };
}

/** Build a RenewingMaterialiseContext whose registry returns `schema` for `tryGetSchema`. */
function ctxOf(opts: { vendor: string | undefined; schema: CredentialSchemaDTO | null; metadata: Record<string, unknown> | null; parsed: Record<string, unknown> }): RenewingMaterialiseContext {
  return {
    connectorInstanceId: INSTANCE_ID,
    organizationId: 'org-1',
    instance: { metadata: opts.metadata } as ConnectorInstance,
    parsed: opts.parsed,
    secretRef: {} as RenewingMaterialiseContext['secretRef'],
    vendor: opts.vendor,
    authType: ConnectorAuthTypeENUM.API_KEY,
    deps: {
      connectorRegistry: { tryGetSchema: () => opts.schema },
    } as unknown as RenewingMaterialiseContext['deps'],
  };
}

// Representative multi-field schemas mirroring real GA vendors.
const datadogSchema = schemaOf('datadog', [
  { key: 'site', displayName: 'Site', type: 'text', required: true },
  { key: 'apiKey', displayName: 'API Key', type: 'password', required: true },
  { key: 'appKey', displayName: 'App Key', type: 'password', required: true },
]);
const servicenowSchema = schemaOf('servicenow', [
  { key: 'instance', displayName: 'Instance', type: 'text', required: true },
  { key: 'username', displayName: 'Username', type: 'text', required: true },
  { key: 'password', displayName: 'Password', type: 'password', required: true },
]);

describe('generic API_KEY materialiser (schema-driven)', () => {
  it('merges non-secret metadata with Vault secrets and returns ALL schema fields (datadog site+apiKey+appKey)', () => {
    const env = materialise(
      ctxOf({
        vendor: 'datadog',
        schema: datadogSchema,
        metadata: { site: 'us5.datadoghq.com' },
        parsed: { apiKey: 'dd-api-key', appKey: 'dd-app-key' },
      }),
    );
    expect(env.authType).toBe(ConnectorAuthTypeENUM.API_KEY);
    expect(env.creds).toEqual({ site: 'us5.datadoghq.com', apiKey: 'dd-api-key', appKey: 'dd-app-key' });
  });

  it('minimal two-field merge {apiKey (Vault) + site (metadata)} → {apiKey, site}', () => {
    const schema = schemaOf('acme', [
      { key: 'apiKey', displayName: 'API Key', type: 'password', required: true },
      { key: 'site', displayName: 'Site', type: 'text', required: true },
    ]);
    const env = materialise(ctxOf({ vendor: 'acme', schema, metadata: { site: 'us5' }, parsed: { apiKey: 'key' } }));
    expect(env.creds).toEqual({ apiKey: 'key', site: 'us5' });
  });

  it('Vault WINS over metadata on a key collision', () => {
    const schema = schemaOf('acme', [
      { key: 'apiKey', displayName: 'API Key', type: 'password', required: true },
      { key: 'site', displayName: 'Site', type: 'text', required: true },
    ]);
    const env = materialise(ctxOf({ vendor: 'acme', schema, metadata: { apiKey: 'STALE', site: 'us5' }, parsed: { apiKey: 'REAL' } }));
    expect((env.creds as Record<string, unknown>).apiKey).toBe('REAL');
  });

  it('resolves a no-apiKey (HARD-400) vendor to its full field set (servicenow instance/username/password)', () => {
    const env = materialise(
      ctxOf({
        vendor: 'servicenow',
        schema: servicenowSchema,
        metadata: { instance: 'dev12345.service-now.com', username: 'svc' },
        parsed: { password: 'pw' },
      }),
    );
    expect(env.creds).toEqual({ instance: 'dev12345.service-now.com', username: 'svc', password: 'pw' });
  });

  it('drops keys not declared in the schema (closed field policy)', () => {
    const env = materialise(
      ctxOf({
        vendor: 'datadog',
        schema: datadogSchema,
        metadata: { site: 'us5', stray: 'nope' },
        parsed: { apiKey: 'k', appKey: 'a', leftover: 'drop-me' },
      }),
    );
    expect(env.creds).toEqual({ site: 'us5', apiKey: 'k', appKey: 'a' });
  });

  it('throws BadRequestException when a required field is missing (datadog appKey absent)', () => {
    expect(() => materialise(ctxOf({ vendor: 'datadog', schema: datadogSchema, metadata: { site: 'us5' }, parsed: { apiKey: 'k' } }))).toThrow(BadRequestException);
  });

  it('throws BadRequestException when a field has the wrong primitive kind', () => {
    expect(() => materialise(ctxOf({ vendor: 'datadog', schema: datadogSchema, metadata: { site: 'us5' }, parsed: { apiKey: 12345, appKey: 'a' } }))).toThrow(BadRequestException);
  });

  it('honors requiredWhen: conditional field is NOT required when its discriminator does not match', () => {
    const schema = schemaOf('cond', [
      { key: 'apiKey', displayName: 'API Key', type: 'password', required: true },
      {
        key: 'authMode',
        displayName: 'Auth Mode',
        type: 'select',
        required: true,
        options: [
          { value: 'token', label: 'Token' },
          { value: 'oauth', label: 'OAuth' },
        ],
      },
      { key: 'clientSecret', displayName: 'Client Secret', type: 'password', required: false, requiredWhen: { fieldKey: 'authMode', equals: 'oauth' } },
    ]);
    // authMode=token → clientSecret not required, absent is fine.
    const env = materialise(ctxOf({ vendor: 'cond', schema, metadata: { authMode: 'token' }, parsed: { apiKey: 'k' } }));
    expect(env.creds).toEqual({ apiKey: 'k', authMode: 'token' });
  });

  it('honors requiredWhen: conditional field IS required when its discriminator matches', () => {
    const schema = schemaOf('cond', [
      { key: 'apiKey', displayName: 'API Key', type: 'password', required: true },
      {
        key: 'authMode',
        displayName: 'Auth Mode',
        type: 'select',
        required: true,
        options: [
          { value: 'token', label: 'Token' },
          { value: 'oauth', label: 'OAuth' },
        ],
      },
      { key: 'clientSecret', displayName: 'Client Secret', type: 'password', required: false, requiredWhen: { fieldKey: 'authMode', equals: 'oauth' } },
    ]);
    expect(() => materialise(ctxOf({ vendor: 'cond', schema, metadata: { authMode: 'oauth' }, parsed: { apiKey: 'k' } }))).toThrow(BadRequestException);
  });

  it('falls back to single-apiKey extraction when the vendor has no registered schema', () => {
    const env = materialise(ctxOf({ vendor: undefined, schema: null, metadata: null, parsed: { apiKey: 'lone-key' } }));
    expect(env.creds).toEqual({ apiKey: 'lone-key' });
  });

  it('fallback throws BadRequestException when apiKey missing and no schema', () => {
    expect(() => materialise(ctxOf({ vendor: 'unknown', schema: null, metadata: null, parsed: {} }))).toThrow(BadRequestException);
  });
});
