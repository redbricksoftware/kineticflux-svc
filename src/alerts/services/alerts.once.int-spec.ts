import { randomUUID } from 'node:crypto';
import { DataSource, IsNull } from 'typeorm';
import { Alert, AlertKindENUM, AlertSeverityENUM, AlertSourceENUM } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../entities.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { installMissingOrgFilterGuard } from '../../assist/guards/missing-org-filter.guard.js';
import { AlertService, type CreateAlertInput } from './alerts.service.js';

/** Runs against the migrated test database, like run-artifact.sweep.int-spec.ts. */
describe('AlertService.create on Postgres', () => {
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
    installMissingOrgFilterGuard(ds); // as main.ts does it outside production
    await ds.query(`INSERT INTO "organizations" ("organizationId", "name", "slug") VALUES ($1, 'once', $2)`, [organizationId, `once-${organizationId}`]);
    service = new AlertService(ds.getRepository(Alert), ds, { sendMessage } as unknown as KFEventEmitterV2);
  });
  afterAll(async () => {
    await ds.query(`DELETE FROM "alerts" WHERE "organizationId" = $1`, [organizationId]);
    await ds.query(`DELETE FROM "organizations" WHERE "organizationId" = $1`, [organizationId]);
    await ds.destroy();
  });

  afterEach(async () => {
    await ds.query(`DELETE FROM "alerts" WHERE "organizationId" = $1`, [organizationId]);
    sendMessage.mockClear();
  });

  it('`once` writes one row and one event for concurrent, late and resolved repetitions (svc-111-01)', async () => {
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

  const failed: CreateAlertInput = { organizationId, kind: AlertKindENUM.RUN_FAILED, severity: AlertSeverityENUM.ERROR, title: 'failed', source: AlertSourceENUM.FLOW, sourceId: 'flow' };
  const recovered: CreateAlertInput = { ...failed, kind: AlertKindENUM.RUN_RECOVERED, severity: AlertSeverityENUM.SUCCESS, title: 'recovered', recoversKind: AlertKindENUM.RUN_FAILED, forceNew: true };
  const sent = (name: string): number => sendMessage.mock.calls.filter(([event]) => event === name).length;

  it('merges the first failures of a flow when they come at once (svc-004-02)', async () => {
    await Promise.all(Array.from({ length: 8 }, () => service.create(failed)));

    expect(await ds.getRepository(Alert).findBy({ organizationId })).toMatchObject([{ impact: { count: 8 } }]);
    expect([sent('alert.created'), sent('alert.merged')]).toEqual([1, 7]);
  });

  it('one success ends every open failure of the flow, and is reported once (svc-004-01)', async () => {
    await service.create(failed);
    await ds.query(`UPDATE "alerts" SET "createdAt" = now() - interval '1 hour' WHERE "organizationId" = $1`, [organizationId]);
    const newest = await service.create(failed);
    await service.create({ ...failed, sourceId: 'another flow' });

    const results = await Promise.all([service.create(recovered), service.create(recovered), service.create(recovered)]);

    expect(results.filter(Boolean)).toMatchObject([{ relatedAlertId: newest?.alertId }]);
    expect(await ds.getRepository(Alert).findBy({ organizationId, kind: AlertKindENUM.RUN_FAILED, resolvedAt: IsNull() })).toMatchObject([{ sourceId: 'another flow' }]);
    expect(sent('alert.resolved')).toBe(2);
  });

  it('a recovery resolves its incident with the org filter guard on (svc-1021-03)', async () => {
    const input = { organizationId, severity: AlertSeverityENUM.WARNING, title: 'flow', source: AlertSourceENUM.FLOW, sourceId: randomUUID() };
    const incident = await service.create({ ...input, kind: AlertKindENUM.RUN_FAILED });
    const recovery = await service.create({ ...input, kind: AlertKindENUM.RUN_RECOVERED, recoversKind: AlertKindENUM.RUN_FAILED });
    expect(recovery?.relatedAlertId).toBe(incident?.alertId);
    expect((await ds.getRepository(Alert).findOneByOrFail({ organizationId, alertId: incident!.alertId })).resolvedAt).not.toBeNull();
  });
});
