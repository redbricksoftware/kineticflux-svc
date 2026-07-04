import { BadRequestException } from '@nestjs/common';
import { ConnectorAuthTypeENUM, SftpCredentialsDTO } from '@kineticflux/shared-dto';
import type { ConnectorInstance } from '@kineticflux/shared-dto';
import type { MaterialiserEntry, MaterialiserDeps } from '../context.js';
import type { ValidationEntry } from '../validation.types.js';
import { requireFieldFromMerged } from '../helpers.js';

/**
 * Credential shape for an SFTP ConnectorInstance. Mirrors
 * `SftpCredentialsDTO` from shared-dto — the entire JSON object is stored
 * in Vault by the existing svc machinery and returned verbatim, with
 * shape validation applied below.
 */
export interface ResolvedSftpCredentials {
  readonly host: string;
  readonly port?: number;
  readonly username: string;
  readonly hostKeyFingerprint: string | null;
  readonly authMode: 'password' | 'ssh_key' | 'ssh_key_with_passphrase';
  readonly password?: string;
  readonly privateKey?: string;
  readonly passphrase?: string;
}

// Strip `readonly` so the SFTP materialiser can assign progressively
// without fighting the typecheck.
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

function materialiseSftp(connectorInstanceId: string, instance: ConnectorInstance, parsed: Record<string, unknown>, deps: MaterialiserDeps): ResolvedSftpCredentials {
  // Post-Task-3: schema-driven `splitCredsByClassification` places non-secret
  // fields (host/port/username/authMode/hostKeyFingerprint) in metadata and
  // secret-typed fields (password/privateKey/passphrase) in vault. Merge to
  // read every field from a single view; vault wins on overlap as a
  // defensive measure against any future regression that double-stores a
  // secret in metadata.
  const merged: Record<string, unknown> = { ...(instance.metadata ?? {}), ...parsed };

  // Location ('metadata' vs 'vault secret') is derived from the schema's
  // field `type` inside `requireFieldFromMerged` — no per-vendor location
  // map is required, the schema is the single source of truth. `port` is
  // numeric (type='number') and `authMode` is a select with discrete enum
  // values, so both keep their bespoke checks below — the helper only
  // handles required non-empty strings.
  const schema = deps.connectorRegistry.getSchema('sftp');
  const require = (key: string) => requireFieldFromMerged(connectorInstanceId, schema, merged, key);

  const host = require('host');
  const username = require('username');
  const authMode = merged.authMode;
  if (authMode !== 'password' && authMode !== 'ssh_key' && authMode !== 'ssh_key_with_passphrase') {
    throw new BadRequestException(`ConnectorInstance ${connectorInstanceId}: invalid \`authMode\`='${String(authMode)}' on metadata`);
  }

  const result: Mutable<ResolvedSftpCredentials> = {
    host,
    username,
    authMode,
    hostKeyFingerprint: typeof merged.hostKeyFingerprint === 'string' ? merged.hostKeyFingerprint : null,
  };

  if (typeof merged.port === 'number' && Number.isInteger(merged.port)) {
    result.port = merged.port;
  }
  if (authMode === 'password') {
    result.password = require('password');
  }
  if (authMode === 'ssh_key' || authMode === 'ssh_key_with_passphrase') {
    result.privateKey = require('privateKey');
  }
  if (authMode === 'ssh_key_with_passphrase') {
    result.passphrase = require('passphrase');
  }

  return result;
}

export const sftpEntries: MaterialiserEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.SFTP,
    materialise: (ctx) => ({ authType: ConnectorAuthTypeENUM.SFTP, creds: materialiseSftp(ctx.connectorInstanceId, ctx.instance, ctx.parsed, ctx.deps) }),
  },
];

export const sftpValidationEntries: ValidationEntry[] = [
  {
    authType: ConnectorAuthTypeENUM.SFTP,
    dtoClass: SftpCredentialsDTO,
    label: 'SFTP',
    postValidate: async (dto, ctx) => {
      const instance = dto as SftpCredentialsDTO;
      // SSRF guard: reject hosts that resolve to loopback / RFC-1918 /
      // link-local / metadata ranges so a flow author with
      // CONNECTOR_INSTANCE_CREATE can't direct the runner to probe internal
      // services. enforceSftpHostSsrfGuard is DNS-resolving and runs in EVERY
      // env (the prod-only string-match gate + its DNS-rebinding hole were
      // removed — Task 1.1 / sec G6). The thrown shape is shared with the
      // fast-path credsJsonPatch validator so an edit touching `host` alone
      // (without the full credsJson rotate) re-applies the same gate.
      await ctx.deps.ssrfGuard.enforceSftpHostSsrfGuard(instance.host);
    },
  },
];
