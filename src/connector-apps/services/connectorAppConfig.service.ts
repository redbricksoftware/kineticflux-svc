import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { ConnectorOauthApp, SecretAccessActorTypeENUM, SecretAccessSourceENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import type { AccessContext } from '../../secretRefs/services/vault.client.js';
import { VaultClient } from '../../secretRefs/services/vault.client.js';
import { setConnectorAppSnapshot, type ConnectorAppRecord } from '../connectorAppConfig.store.js';

/** How often the cache re-reads the table, so a mutation made by another svc instance converges. */
export const CONNECTOR_APP_RELOAD_INTERVAL_MS = 60_000;

/**
 * Platform-scope audit context for the credential reads. These rows have no
 * owning organization (organizationId null, per `AccessContext`), and the actor
 * is this service rather than a user — a reload is triggered by boot, the TTL
 * sweep, or a mutation event, never by a request.
 */
const SYSTEM_VAULT_CTX: AccessContext = {
  organizationId: null,
  actorType: SecretAccessActorTypeENUM.SYSTEM,
  actorId: 'connector-app-config',
  source: SecretAccessSourceENUM.SVC,
};

/** Pick a field off the Vault blob only when it is actually a string. */
function readStringField(blob: Record<string, unknown>, key: string): string | undefined {
  const value = blob[key];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Keeps the process-local connector-app snapshot fresh.
 *
 * The snapshot lives in `connectorAppConfig.store.ts` (a plain module) because
 * its reader — the synchronous `envOr` chokepoint on the OAuth connector base —
 * has no access to the DI graph. This service is the only writer.
 *
 * Refresh triggers: boot, the `connector_app.updated` / `connector_app.deleted`
 * events (same-instance mutations, immediate), and a 60s sweep (mutations made
 * by OTHER svc instances, eventually).
 */
@Injectable()
export class ConnectorAppConfigService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ConnectorAppConfigService.name);
  /**
   * vendor → updatedDate-at-last-successful-Vault-read; gates re-reads so the
   * TTL sweep doesn't spam secret_access_logs.
   *
   * The gate keys off the ROW, so a credential rotated directly in Vault
   * without touching the row is invisible until the row is next written (or svc
   * restarts). The admin update path bumps updatedDate whenever it writes
   * Vault, so the supported rotation path is unaffected.
   */
  private readonly vaultReadMarks = new Map<string, number>();
  private cache = new Map<string, ConnectorAppRecord>();
  private sweep?: NodeJS.Timeout;
  /** Tail of the reload chain — see {@link reload}. */
  private queue: Promise<void> = Promise.resolve();

  constructor(
    @InjectRepository(ConnectorOauthApp, 'read') private readonly repoRead: Repository<ConnectorOauthApp>,
    private readonly vault: VaultClient,
  ) {}

  async onModuleInit(): Promise<void> {
    // Boot must not depend on this table (or on Vault): every vendor still has
    // a working env-var fallback, so a failed initial load degrades to "no
    // store records" rather than taking svc down. The sweep below is started
    // either way so a load that failed because migrations hadn't landed yet
    // recovers on its own within a minute.
    try {
      await this.reload();
    } catch (err) {
      this.logger.warn(`initial connector-app load failed; starting with an empty snapshot (env fallback applies): ${err instanceof Error ? err.message : String(err)}`);
    }
    this.sweep = setInterval(() => {
      void this.reload().catch((err) => this.logger.warn(`connector-app TTL reload failed: ${err instanceof Error ? err.message : String(err)}`));
    }, CONNECTOR_APP_RELOAD_INTERVAL_MS);
    this.sweep.unref?.();
  }

  onModuleDestroy(): void {
    if (this.sweep) {
      clearInterval(this.sweep);
      this.sweep = undefined;
    }
  }

  @OnEvent('connector_app.updated')
  @OnEvent('connector_app.deleted')
  async onMutation(): Promise<void> {
    await this.reload();
  }

  /**
   * Reloads run one at a time, chained onto whatever is already in flight.
   *
   * A mutation event and the TTL sweep can fire concurrently. Run in parallel,
   * the one that STARTED first can finish last and publish its older read over
   * the newer one — the admin's just-saved credentials would then stay invisible
   * for a full sweep interval. Serializing means each reload queries the DB
   * strictly after the previous one finished, so the last publish is always the
   * freshest read. Each caller still sees its own reload's error; the chain
   * itself swallows failures so one bad reload can't wedge the queue.
   */
  async reload(): Promise<void> {
    const run = this.queue.then(
      () => this.loadOnce(),
      () => this.loadOnce(),
    );
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async loadOnce(): Promise<void> {
    // Platform table — no organizationId to scope by, and soft-deleted rows are
    // excluded by TypeORM's @DeleteDateColumn handling.
    const rows = await this.repoRead.find();
    const next = new Map<string, ConnectorAppRecord>();
    for (const row of rows) {
      const record: ConnectorAppRecord = {
        vendor: row.vendor,
        enabled: row.enabled,
        redirectUri: row.redirectUri ?? undefined,
        config: row.config ?? undefined,
      };
      if (row.credentialsVaultPath) {
        const mark = row.standardFields?.updatedDate?.getTime() ?? 0;
        const prev = this.cache.get(row.vendor);
        if (prev && this.vaultReadMarks.get(row.vendor) === mark) {
          // Unchanged since the last SUCCESSFUL Vault read — reuse the cached
          // secrets. Without this the 60s sweep writes a secret_access_logs row
          // per vendor per minute, forever.
          record.clientId = prev.clientId;
          record.clientSecret = prev.clientSecret;
          record.signingSecret = prev.signingSecret;
        } else {
          try {
            const raw = await this.vault.read(row.credentialsVaultPath, SYSTEM_VAULT_CTX);
            let parsed: unknown;
            try {
              parsed = JSON.parse(raw);
            } catch {
              // NEVER surface V8's SyntaxError message: it embeds a window of
              // the INPUT (`Unexpected token 'x', ..."ntSecret":x"sk_live_"...`),
              // and here the input IS the credential blob — a path holding a raw
              // secret instead of a JSON envelope echoes the whole secret. The
              // outer handler logs err.message, and logger redaction is
              // key-based so it cannot scrub a message string. Fixed text only.
              throw new Error('credential blob is not valid JSON');
            }
            if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
              throw new Error('credential blob is not a JSON object');
            }
            const blob = parsed as Record<string, unknown>;
            record.clientId = readStringField(blob, 'clientId');
            record.clientSecret = readStringField(blob, 'clientSecret');
            record.signingSecret = readStringField(blob, 'signingSecret');
            // Marked only on success, so a failed read is retried next sweep
            // rather than being remembered as done.
            this.vaultReadMarks.set(row.vendor, mark);
          } catch (err) {
            // Degrade, never crash: an unreachable Vault must not blank out
            // credentials that are already working in-process. NOTE the error
            // is logged by message only — the blob is secret material.
            this.logger.warn(`Vault read failed for connector-app ${row.vendor}; keeping stale credentials if any: ${err instanceof Error ? err.message : String(err)}`);
            if (prev) {
              record.clientId = prev.clientId;
              record.clientSecret = prev.clientSecret;
              record.signingSecret = prev.signingSecret;
            }
          }
        }
      }
      next.set(row.vendor, record);
    }
    // Drop marks for vendors that are gone, so a row deleted and re-created
    // with the same updatedDate can never reuse a stale cached secret.
    for (const vendor of this.vaultReadMarks.keys()) {
      if (!next.has(vendor)) this.vaultReadMarks.delete(vendor);
    }
    this.cache = next;
    setConnectorAppSnapshot(new Map(this.cache));
  }
}
