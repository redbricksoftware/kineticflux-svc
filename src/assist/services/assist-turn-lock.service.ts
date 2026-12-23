import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { EntityManager, Repository } from 'typeorm';
import { AssistTurnLease } from '../entities/assist-turn-lease.entity.js';

/** The turn before this one did not end in time. The message is for the person who wrote. */
export const TURN_IN_PROGRESS_CODE = 'turn_in_progress';
export const TURN_IN_PROGRESS_MESSAGE = 'The assistant is still finishing the previous message. This message was not sent. Wait a moment, then send it again.';
/** Another turn took over, because this one gave no sign of life for longer than a lease lasts. */
export const TURN_TAKEN_OVER_CODE = 'turn_taken_over';
export const TURN_TAKEN_OVER_MESSAGE = 'This answer was interrupted, and a newer message took its place. Changes that were not saved yet are lost.';

/** How long a turn waits for the one before it. A stopped turn only finishes the action that is running. */
export const TURN_WAIT_MS = 20_000;
/** A server that dies blocks its conversation for this long at most: less than the wait, so the next message still gets its answer. */
export const TURN_LEASE_MS = 15_000;
const POLL_MS = 100;

export interface TurnLease {
  /** For the transaction of a save: throws when another turn has taken over, and keeps others from doing so until the commit. */
  readonly guard: (em: EntityManager) => Promise<void>;
  readonly isLost: () => boolean;
  /** Lets the next turn begin. For when all is saved, but something else, such as the billing, still takes its time. */
  readonly end: () => Promise<void>;
}

/**
 * One turn at a time, over all servers. A turn reads the draft at its start and writes it
 * back whole, so a second one that starts in between would undo its work, or lose its own.
 * All times are those of the database.
 */
@Injectable()
export class AssistTurnLock {
  private readonly logger = new Logger(AssistTurnLock.name);

  constructor(@InjectRepository(AssistTurnLease) private readonly leases: Repository<AssistTurnLease>) {}

  /**
   * Runs `turn` after the one before it has ended, and not at all when `left` fires first.
   * `onLost` is called when another turn took over while this one still runs.
   */
  async run(organizationId: string, subjectId: string, left: AbortSignal, onLost: () => void, turn: (lease: TurnLease) => Promise<void>, waitMs = TURN_WAIT_MS): Promise<void> {
    const holder = randomUUID();
    const key = [organizationId, subjectId, holder];
    const until = Date.now() + waitMs;
    while (!(await this.take(key))) {
      if (Date.now() >= until) throw new ConflictException({ code: TURN_IN_PROGRESS_CODE, message: TURN_IN_PROGRESS_MESSAGE });
      await sleep(POLL_MS);
      if (left.aborted) return;
    }

    let lost = false;
    const lose = () => {
      if (lost) return;
      lost = true;
      this.logger.warn(`a running turn was taken over: ${subjectId}`);
      onLost();
    };
    const renewal = setInterval(() => {
      this.renew(key).then(
        (ours) => (ours || ended ? undefined : lose()),
        (e: unknown) => this.logger.warn(`renewal failed, the next follows: ${(e as Error).message}`),
      );
    }, TURN_LEASE_MS / 3);
    renewal.unref();
    let ended: Promise<void> | undefined;
    const end = () => {
      clearInterval(renewal);
      return (ended ??= this.leases.delete({ organizationId, subjectId, holder }).then(
        () => undefined,
        (e: unknown) => this.logger.warn(`release failed, the lease ends by itself: ${(e as Error).message}`),
      ));
    };
    try {
      await turn({
        end,
        isLost: () => lost,
        guard: async (em) => {
          const rows = await em.query<unknown[]>(`SELECT 1 FROM "assist_turn_leases" WHERE "organizationId" = $1 AND "subjectId" = $2 AND "holder" = $3 FOR SHARE`, key);
          if (rows.length > 0) return;
          lose();
          throw new ConflictException({ code: TURN_TAKEN_OVER_CODE, message: TURN_TAKEN_OVER_MESSAGE });
        },
      });
    } finally {
      await end();
    }
  }

  /**
   * Never waits for the row. The save of a server that froze keeps it locked, and whoever
   * waited for it would hold a connection all that time (svc-933-02): it counts as busy.
   */
  private async take(key: string[]): Promise<boolean> {
    const rows = await this.leases.query<unknown[]>(
      `WITH "free" AS (
         SELECT 1 FROM "assist_turn_leases" WHERE "organizationId" = $1 AND "subjectId" = $2 AND "expiresAt" < clock_timestamp() FOR UPDATE SKIP LOCKED
       ), "taken" AS (
         UPDATE "assist_turn_leases" SET "holder" = $3, "expiresAt" = clock_timestamp() + $4 * interval '1 millisecond'
         WHERE "organizationId" = $1 AND "subjectId" = $2 AND EXISTS (SELECT 1 FROM "free") RETURNING 1
       ), "added" AS (
         INSERT INTO "assist_turn_leases" ("organizationId", "subjectId", "holder", "expiresAt")
         VALUES ($1, $2, $3, clock_timestamp() + $4 * interval '1 millisecond') ON CONFLICT DO NOTHING RETURNING 1
       ) SELECT 1 FROM "taken" UNION ALL SELECT 1 FROM "added"`,
      [...key, TURN_LEASE_MS],
    );
    return rows.length > 0;
  }

  /** Whether the lease is still ours. One that ran out but that nobody took is, and so is one that our own save keeps locked. */
  private async renew(key: string[]): Promise<boolean> {
    const rows = await this.leases.query<unknown[]>(
      `WITH "free" AS (
         SELECT 1 FROM "assist_turn_leases" WHERE "organizationId" = $1 AND "subjectId" = $2 AND "holder" = $3 FOR UPDATE SKIP LOCKED
       ), "renewed" AS (
         UPDATE "assist_turn_leases" SET "expiresAt" = clock_timestamp() + $4 * interval '1 millisecond'
         WHERE "organizationId" = $1 AND "subjectId" = $2 AND "holder" = $3 AND EXISTS (SELECT 1 FROM "free") RETURNING 1
       ) SELECT 1 FROM "assist_turn_leases" WHERE "organizationId" = $1 AND "subjectId" = $2 AND "holder" = $3`,
      [...key, TURN_LEASE_MS],
    );
    return rows.length > 0;
  }
}
