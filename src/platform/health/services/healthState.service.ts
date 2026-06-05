import { Inject, Injectable, Logger } from '@nestjs/common';
import { Redis } from 'ioredis';
import { HEALTH_REDIS_TOKEN } from '../healthRedis.provider.js';
import type { HealthStatus, ProbeResult } from '../probes/healthProbe.interface.js';

/** Safe JSON.parse — returns null on any error rather than throwing. */
function safeParse(json: string): EntityState | null {
  try {
    return JSON.parse(json) as EntityState;
  } catch {
    new Logger('HealthStateService').warn('Failed to parse health state JSON', { json: json.slice(0, 80) });
    return null;
  }
}

export interface EntityState {
  status: HealthStatus;
  consecutiveFailures: number;
  /** Tracks consecutive 'up' results while recovering from 'down' (debounce). */
  consecutiveSuccesses: number;
  lastCheckAt: string; // ISO
  lastTransitionAt: string | null;
  lastErrorSummary: string | null;
}

export interface ComputedTransition {
  entityId: string;
  fromStatus: HealthStatus;
  toStatus: 'up' | 'down';
  atTs: Date;
  errorSummary: string | null;
}

const KEY = 'kf:health:state';
const TTL_SECONDS = 60;

@Injectable()
export class HealthStateService {
  constructor(@Inject(HEALTH_REDIS_TOKEN) private readonly redis: Redis) {}

  async readState(entityId: string): Promise<EntityState | null> {
    const raw = await this.redis.hget(KEY, entityId);
    if (!raw) return null;
    return safeParse(raw);
  }

  async readAllStates(): Promise<Record<string, EntityState>> {
    const raw = await this.redis.hgetall(KEY);
    const out: Record<string, EntityState> = {};
    for (const [id, json] of Object.entries(raw)) {
      const parsed = safeParse(json);
      if (parsed) out[id] = parsed;
    }
    return out;
  }

  /**
   * Records a probe result and computes whether a transition fires.
   * Debounce: 2 consecutive failures → down; 2 consecutive successes → up
   * (the up debounce only applies to the down→up path; unknown→up fires on 1).
   * Returns the transition descriptor when one fires; otherwise null.
   */
  async recordProbe(entityId: string, result: ProbeResult, now: Date): Promise<ComputedTransition | null> {
    const prev = await this.readState(entityId);
    const prevStatus: HealthStatus = prev?.status ?? 'unknown';
    let next: EntityState;
    let transition: ComputedTransition | null = null;

    if (result.status === 'unknown') {
      // Probe could not run (e.g., env var unset). Persist 'unknown' and
      // surface the reason via errorSummary. No transition is ever fired —
      // the platform_health_transition entity disallows to_status='unknown'.
      next = {
        status: 'unknown',
        consecutiveFailures: 0,
        consecutiveSuccesses: 0,
        lastCheckAt: now.toISOString(),
        lastTransitionAt: prev?.lastTransitionAt ?? null,
        lastErrorSummary: result.errorSummary?.slice(0, 200) ?? null,
      };
    } else if (result.status === 'up') {
      if (prevStatus === 'down') {
        // Debounce down→up: require 2 consecutive successes before declaring
        // recovery. A single good tick after a blip (e.g. momentary pool drain)
        // no longer fires a transition and immediately re-triggers down.
        const newSuccesses = (prev?.consecutiveSuccesses ?? 0) + 1;
        const fireUp = newSuccesses >= 2;
        if (fireUp) {
          transition = {
            entityId,
            fromStatus: 'down',
            toStatus: 'up',
            atTs: now,
            errorSummary: null,
          };
        }
        next = {
          status: fireUp ? 'up' : 'down',
          consecutiveFailures: 0,
          consecutiveSuccesses: fireUp ? 0 : newSuccesses,
          lastCheckAt: now.toISOString(),
          lastTransitionAt: transition ? now.toISOString() : (prev?.lastTransitionAt ?? null),
          lastErrorSummary: null,
        };
      } else {
        // unknown→up or up→up: fire immediately on first success.
        if (prevStatus !== 'up') {
          transition = {
            entityId,
            fromStatus: prevStatus,
            toStatus: 'up',
            atTs: now,
            errorSummary: null,
          };
        }
        next = {
          status: 'up',
          consecutiveFailures: 0,
          consecutiveSuccesses: 0,
          lastCheckAt: now.toISOString(),
          lastTransitionAt: transition ? now.toISOString() : (prev?.lastTransitionAt ?? null),
          lastErrorSummary: null,
        };
      }
    } else {
      // status === 'down': require 2 consecutive failures
      const newFailures = (prev?.consecutiveFailures ?? 0) + 1;
      const fireDown = prevStatus === 'up' ? newFailures >= 2 : prevStatus === 'unknown';
      if (fireDown && prevStatus !== 'down') {
        transition = {
          entityId,
          fromStatus: prevStatus,
          toStatus: 'down',
          atTs: now,
          errorSummary: result.errorSummary?.slice(0, 200) ?? null,
        };
      }
      next = {
        status: fireDown ? 'down' : prevStatus,
        consecutiveFailures: fireDown ? 0 : newFailures,
        consecutiveSuccesses: 0,
        lastCheckAt: now.toISOString(),
        lastTransitionAt: transition ? now.toISOString() : (prev?.lastTransitionAt ?? null),
        lastErrorSummary: result.errorSummary?.slice(0, 200) ?? null,
      };
    }

    await this.redis.hset(KEY, entityId, JSON.stringify(next));
    await this.redis.expire(KEY, TTL_SECONDS);
    return transition;
  }
}
