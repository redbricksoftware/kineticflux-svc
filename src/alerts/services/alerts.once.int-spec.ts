import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { Alert, AlertKindENUM, AlertSeverityENUM, AlertSourceENUM } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../entities.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { AlertService, type CreateAlertInput } from './alerts.service.js';

/** Runs against the migrated test database, like run-artifact.sweep.int-spec.ts. */
describe('AlertService.create with `once` (svc-111-01)', () => {
  let ds: DataSource;
  let service: AlertService;
  const sendMessage = jest.fn().mockResolvedValue(undefined);
  const organizationId = randomUUID();

  beforeAll(async () => {
    ds = await new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USER ?? 'postgres',
      password: process.env.DB_PASSWORD ?? 'postgres',
      database: process.env.DB_NAME ?? 'kineticflux_svc_test',
      entities: ENTITIES,
    }).initialize();
    await ds.query(`INSERT INTO "organizations" ("organizationId", "name", "slug") VALUES ($1, 'once', $2)`, [organizationId, `once-${organizationId}`]);
    service = new AlertService(ds.getRepository(Alert), ds, { sendMessage } as unknown as KFEventEmitterV2);
  });
  afterAll(async () => {
    await ds.query(`DELETE FROM "alerts" WHERE "organizationId" = $1`, [organizationId]);
    await ds.query(`DELETE FROM "organizations" WHERE "organizationId" = $1`, [organizationId]);
    await ds.destroy();
  });

  it('writes one row and one event for concurrent, late and resolved repetitions', async () => {
    const input = (threshold: string): CreateAlertInput => ({
      organizationId,
      kind: AlertKindENUM.BUDGET_THRESHOLD_WARNING,
      severity: AlertSeverityENUM.WARNING,
      title: threshold,
      source: AlertSourceENUM.SYSTEM,
      sourceId: `credit:2026-12:${threshold}`,
      once: true,
    });

    const results = await Promise.all(Array.from({ length: 8 }, () => service.create(input('PCT_50'))));
    expect(results.filter((r) => r !== null)).toHaveLength(1);

    await ds.query(`UPDATE "alerts" SET "createdAt" = now() - interval '9 days', "resolvedAt" = now() WHERE "organizationId" = $1`, [organizationId]);
    expect(await service.create(input('PCT_50'))).toBeNull();
    expect(await service.create(input('PCT_80'))).not.toBeNull();

    expect(await ds.getRepository(Alert).countBy({ organizationId })).toBe(2);
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });
});
