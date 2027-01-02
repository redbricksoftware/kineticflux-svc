import { HttpException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { VaultUnavailableException } from '../../secretRefs/services/secretStore.js';
import { computeAdvisoryLockKey } from '../utils/advisoryLock.util.js';

export type VaultOperationKind = 'rotation' | 'migration';
/** `given_up`: the server that worked on it has stopped, and nobody does now. */
export type VaultOperationStatus = 'running' | 'succeeded' | 'failed' | 'given_up';

export interface VaultOperationError {
  code: string;
  message: string;
  /** The secrets that stopped it. */
  secrets?: unknown;
}

export interface VaultOperation {
  operationId: string;
  kind: VaultOperationKind;
  status: VaultOperationStatus;
  startedAt: Date;
  endedAt: Date | null;
  /** How many secrets. Final when it has ended; the events tell the progress. */
  done: number;
  failed: number;
  total: number;
  error: VaultOperationError | null;
}

export interface VaultOperationCounts {
  done: number;
  failed?: number;
  total: number;
}

const COLUMNS = `"operationId", "kind", "status", "startedAt", "endedAt", "done", "failed", "total", "error"`;
/** The end is written again after these times. The rotation lock is held meanwhile. */
const RETRY_AFTER_MS = [100, 500, 2000];

/**
 * How the operations that go on after their 202 have ended, for a client that
 * missed the event, and after a restart (web-059-05, web-060-03).
 *
 * An operation holds the rotation lock of its organization from before it is
 * listed here until its end is. So one that is listed as running while nobody
 * holds that lock has lost its server.
 */
@Injectable()
export class VaultOperationService {
  private readonly logger = new Logger(VaultOperationService.name);

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  /** The caller holds the rotation lock, so what was running before is not any more. */
  async start(organizationId: string, operationId: string, kind: VaultOperationKind): Promise<void> {
    await this.dataSource.query(
      `WITH before AS (UPDATE "organization_vault_operations" SET "status" = 'given_up' WHERE "organizationId" = $1 AND "status" = 'running')
       INSERT INTO "organization_vault_operations" ("organizationId", "operationId", "kind") VALUES ($1, $2, $3)`,
      [organizationId, operationId, kind],
    );
  }

  /**
   * Before the event of the end, and before the rotation lock is released. Also
   * for one that was given up, because its session with the lock had broken. Never
   * throws: the operation itself has ended.
   */
  async end(organizationId: string, operationId: string, { done, failed = 0, total }: VaultOperationCounts, error?: VaultOperationError): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.dataSource.query(`UPDATE "organization_vault_operations" SET "status" = $3, "endedAt" = clock_timestamp(), "done" = $4, "failed" = $5, "total" = $6, "error" = $7::jsonb WHERE "organizationId" = $1 AND "operationId" = $2`, [
          organizationId,
          operationId,
          error ? 'failed' : 'succeeded',
          done,
          failed,
          total,
          error ? JSON.stringify(error) : null,
        ]);
        return;
      } catch (err) {
        if (attempt >= RETRY_AFTER_MS.length) {
          this.logger.error(`could not store how vault operation ${operationId} of org ${organizationId} ended (${error?.code ?? 'succeeded'}): ${err instanceof Error ? err.message : String(err)}`);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER_MS[attempt]));
      }
    }
  }

  async get(organizationId: string, operationId: string): Promise<VaultOperation> {
    const operation = await this.find(organizationId, operationId);
    if (!operation) throw new NotFoundException('Vault operation not found');
    return operation;
  }

  async latest(organizationId: string): Promise<VaultOperation | null> {
    return this.find(organizationId, null);
  }

  /** From the writer: a client asks right after the 202. */
  private async find(organizationId: string, operationId: string | null): Promise<VaultOperation | null> {
    // The lock first. The other way round, one that ends in between would look given up.
    const held = await this.isLockHeld(organizationId);
    const rows: VaultOperation[] = await this.dataSource.query(`SELECT ${COLUMNS} FROM "organization_vault_operations" WHERE "organizationId" = $1 AND ($2::uuid IS NULL OR "operationId" = $2) ORDER BY "startedAt" DESC LIMIT 1`, [
      organizationId,
      operationId,
    ]);
    const operation = rows[0];
    if (!operation) return null;
    if (operation.status !== 'running' || held) return operation;
    // Without an id, it may also have begun since the first look.
    return operationId === null ? this.find(organizationId, operation.operationId) : { ...operation, status: 'given_up' };
  }

  /** Looks without taking it, so that no operation is refused because of a question. */
  private async isLockHeld(organizationId: string): Promise<boolean> {
    const [{ held }]: Array<{ held: boolean }> = await this.dataSource.query(
      `SELECT EXISTS (SELECT 1 FROM pg_locks WHERE "locktype" = 'advisory' AND "granted" AND "mode" = 'ExclusiveLock' AND "objsubid" = 1
         AND "database" = (SELECT oid FROM pg_database WHERE datname = current_database())
         AND "classid"::bigint = (($1::bigint >> 32) & 4294967295) AND "objid"::bigint = ($1::bigint & 4294967295)) AS "held"`,
      [computeAdvisoryLockKey(organizationId, 'rotation')],
    );
    return held;
  }
}

/** What a client may know of an error: the code and text of a refusal by svc. Not the text of any other, which may hold anything. */
export function vaultOperationError(err: unknown): VaultOperationError {
  if (err instanceof VaultUnavailableException) return { code: 'VAULT_UNREACHABLE', message: 'The secret store cannot be reached. Nothing was lost; repeat this later.' };
  if (err instanceof HttpException) {
    const response = err.getResponse();
    const { code, message, secrets } = (typeof response === 'object' ? response : {}) as Partial<VaultOperationError>;
    const text = typeof message === 'string' ? message : err.message;
    const found = code ?? /^[A-Z][A-Z0-9_]+(?= |:|$)/.exec(text)?.[0];
    if (found) return { code: found, message: text, ...(secrets ? { secrets } : {}) };
  }
  return { code: 'INTERNAL_ERROR', message: 'The server had an error. Nothing was lost; repeat this.' };
}
