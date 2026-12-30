import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import pg from 'pg';
import { TokenSvcClientService } from '../../src/token-svc/services/token-svc-client.service.js';

/** The token service that globalSetup.mjs has started, see there. */
export type Instance = { url: string; adminKey: string; database: string };
const instance = (name: string): Instance => {
  const given = process.env[name];
  if (!given) throw new Error('These tests need the token service: run them with `npm run test:contract`.');
  return JSON.parse(given) as Instance;
};
export const deployed = instance('CONTRACT_DEPLOYED');

export const configOf = ({ url, adminKey }: Instance, more: Record<string, string> = {}): ConfigService => new ConfigService({ TOKEN_SVC_BASE_URL: url, TOKEN_SVC_ADMIN_KEY: adminKey, ...more });
/** svc's own client. */
export const clientOf = (of: Instance): TokenSvcClientService => new TokenSvcClientService(configOf(of));

const pools = new Map<string, pg.Pool>();
/** Reads and prepares rows as the owner of the database, past row level security. */
export async function rows<T = Record<string, unknown>>(database: string, sql: string, params: unknown[] = []): Promise<T[]> {
  if (!pools.has(database)) pools.set(database, new pg.Pool({ connectionString: database, max: 2 }));
  return (await pools.get(database)!.query(sql, params)).rows as T[];
}
export const closeDatabases = async (): Promise<void> => {
  await Promise.all([...pools.values()].map((pool) => pool.end()));
  pools.clear();
};

/** svc's own database, migrated. */
export const svcDatabase = process.env.CONTRACT_SVC_DATABASE!;

/** An organization that exists in the token service. */
export async function newOrganization(client: TokenSvcClientService, more: Record<string, unknown> = {}): Promise<string> {
  const id = randomUUID();
  await client.adminPost('/v1/admin/organizations', { id, name: `Contract ${id}`, ...more });
  return id;
}

export interface StoredUsage {
  billable: boolean;
  waived_reason: string | null;
  credits_charged_micro: string;
  cost_cents: string | null;
  metadata: Record<string, unknown>;
}
export const usageOf = (of: Instance, orgId: string): Promise<StoredUsage[]> =>
  rows<StoredUsage>(of.database, 'SELECT billable, waived_reason, credits_charged_micro::text, cost_cents::text, metadata FROM usage_events WHERE org_id = $1 ORDER BY occurred_at', [orgId]);

export interface StoredMeterEvent {
  slug: string;
  quantity_micro: string;
  billable: boolean;
  waived_reason: string | null;
  idempotency_key: string;
  dimensions: Record<string, unknown>;
}
export const meterEventsOf = (of: Instance, orgId: string): Promise<StoredMeterEvent[]> =>
  rows<StoredMeterEvent>(
    of.database,
    'SELECT m.slug, e.quantity_micro::text, e.billable, e.waived_reason, e.idempotency_key, e.dimensions FROM meter_events e JOIN meters m ON m.id = e.meter_id WHERE e.org_id = $1 ORDER BY e.occurred_at, e.idempotency_key',
    [orgId],
  );

export async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, ms = 30_000): Promise<T> {
  for (const end = Date.now() + ms; ;) {
    const value = await read();
    if (done(value) || Date.now() > end) return value;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
