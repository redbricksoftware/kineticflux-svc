import { Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import { SecretAccessActionENUM, SecretAccessActorTypeENUM, SecretAccessSourceENUM } from '@kineticflux/shared-dto';
import type { VaultTokenProvider } from './vaultTokenProvider';

export interface AccessContext {
  // null = platform-level operation with no owning organization.
  organizationId: string | null;
  secretRefId?: string;
  actorType: SecretAccessActorTypeENUM;
  actorId: string;
  source: SecretAccessSourceENUM;
  ipAddress?: string;
}

export interface SecretAccessLogEntry extends AccessContext {
  action: SecretAccessActionENUM;
  succeeded: boolean;
  errorReason?: string;
  ts: Date;
}

export interface VaultClientDeps {
  baseUrl: string;
  tokenProvider: VaultTokenProvider;
  recordAccess: (entry: SecretAccessLogEntry) => void;
}

@Injectable()
export class VaultClient {
  private readonly logger = new Logger(VaultClient.name);

  constructor(private readonly deps: VaultClientDeps) {}

  async read(path: string, ctx: AccessContext): Promise<string> {
    return this.execute<string>(path, ctx, SecretAccessActionENUM.READ, async (token) => {
      const res = await fetch(`${this.deps.baseUrl}/v1/${path}`, {
        headers: { 'X-Vault-Token': token },
      });
      if (res.status === 401 || res.status === 403) return { kind: 'auth-error', status: res.status };
      if (!res.ok) return { kind: 'error', status: res.status };
      const body = (await res.json()) as { data: { data: { value: string } } };
      return { kind: 'ok', value: body.data.data.value };
    });
  }

  async write(path: string, value: string, ctx: AccessContext): Promise<void> {
    await this.execute<void>(path, ctx, SecretAccessActionENUM.WRITE, async (token) => {
      const res = await fetch(`${this.deps.baseUrl}/v1/${path}`, {
        method: 'POST',
        headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: { value } }),
      });
      if (res.status === 401 || res.status === 403) return { kind: 'auth-error', status: res.status };
      if (!res.ok) return { kind: 'error', status: res.status };
      return { kind: 'ok', value: undefined };
    });
  }

  async delete(path: string, ctx: AccessContext): Promise<void> {
    await this.execute<void>(path, ctx, SecretAccessActionENUM.DELETE, async (token) => {
      const res = await fetch(`${this.deps.baseUrl}/v1/${path}`, {
        method: 'DELETE',
        headers: { 'X-Vault-Token': token },
      });
      if (res.status === 401 || res.status === 403) return { kind: 'auth-error', status: res.status };
      if (!res.ok) return { kind: 'error', status: res.status };
      return { kind: 'ok', value: undefined };
    });
  }

  private async execute<T>(path: string, ctx: AccessContext, action: SecretAccessActionENUM, op: (token: string) => Promise<{ kind: 'ok'; value: T } | { kind: 'error'; status: number } | { kind: 'auth-error'; status: number }>): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.deps.tokenProvider.getToken();
      const result = await op(token);
      if (result.kind === 'ok') {
        this.deps.recordAccess({ ...ctx, action, succeeded: true, ts: new Date() });
        return result.value;
      }
      if (result.kind === 'auth-error') {
        if (attempt === 0) {
          await this.deps.tokenProvider.forceRefresh();
          continue;
        }
        this.deps.recordAccess({
          ...ctx,
          action: SecretAccessActionENUM.AUTH_FAILED,
          succeeded: false,
          errorReason: `Vault ${result.status}`,
          ts: new Date(),
        });
        throw new InternalServerErrorException(`Vault auth failed (${result.status})`);
      }
      this.deps.recordAccess({
        ...ctx,
        action,
        succeeded: false,
        errorReason: `Vault ${result.status}`,
        ts: new Date(),
      });
      throw new InternalServerErrorException(`Vault ${action} failed (${result.status})`);
    }
    // Unreachable — loop always returns or throws.
    throw new InternalServerErrorException('Vault operation exhausted attempts');
  }
}
