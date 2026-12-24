import { Logger } from '@nestjs/common';
import type { DataSource } from 'typeorm';

/** The Postgres channel on which one server tells all of them, itself too, what happened to an agent. */
export const AGENT_CHANGES_CHANNEL = 'agent_changes';

/** Redis Pub/Sub channel mirroring {@link AGENT_CHANGES_CHANNEL} for redundant cross-pod revocation fanout. */
export const REDIS_AGENT_CHANGES_CHANNEL = 'kf:agent_changes';

/**
 * The stream of an agent, its cached token and its count of runs are in the memory of one server, and any
 * other may handle the request that ends them (svc-002-08, svc-004-09, svc-002-05).
 */
export type AgentChange = { kind: 'revoked' | 'deleted' | 'token_rotated'; agentId: string } | { kind: 'run_ended'; agentId: string; flowRunId: string };

const logger = new Logger('AgentChanges');

/**
 * Call it when the change is committed. Never throws: the change holds without it. A server that hears nothing
 * asks for the token again within the time that it is cached, and counts the runs again in its sweep.
 */
export async function announceAgentChange(ds: DataSource, change: AgentChange): Promise<void> {
  try {
    await ds.query('SELECT pg_notify($1, $2)', [AGENT_CHANGES_CHANNEL, JSON.stringify(change)]);
  } catch (err) {
    logger.warn(`could not tell the other servers that an agent changed (${change.kind}): ${(err as Error).message}`, { agentId: change.agentId });
  }
}

/**
 * Redundant Redis Pub/Sub broadcast alongside Postgres `LISTEN/NOTIFY` so agent
 * revocations/rotations/deletes propagate across pods even if a pg listener is
 * reconnecting. Never throws.
 */
export async function publishAgentChangeRedis(redis: { publish(channel: string, message: string): Promise<unknown> } | undefined, change: AgentChange): Promise<void> {
  if (!redis) return;
  try {
    await redis.publish(REDIS_AGENT_CHANGES_CHANNEL, JSON.stringify(change));
  } catch (err) {
    logger.warn(`could not publish agent change to Redis (${change.kind}): ${(err as Error).message}`, { agentId: change.agentId });
  }
}

/** Null for anything else. */
export function parseAgentChange(payload: string | undefined): AgentChange | null {
  try {
    const { kind, agentId, flowRunId } = JSON.parse(payload ?? '') as Record<string, unknown>;
    if (typeof agentId !== 'string') return null;
    if (kind === 'revoked' || kind === 'deleted' || kind === 'token_rotated') return { kind, agentId };
    return kind === 'run_ended' && typeof flowRunId === 'string' ? { kind, agentId, flowRunId } : null;
  } catch {
    return null;
  }
}
