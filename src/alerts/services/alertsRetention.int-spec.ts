import { randomUUID } from 'node:crypto';
import { Alert, AlertKindENUM, AlertSeverityENUM, AlertSourceENUM, Organization } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import { ENTITIES } from '../../app.module.js';
import { installMissingOrgFilterGuard } from '../../assist/guards/missing-org-filter.guard.js';
import { AlertsRetentionService } from './alertsRetention.service.js';

/** The guard of main.ts is on wherever NODE_ENV is not production, and refused the second statement (svc-1018-02). */
describe('the retention of alerts (real Postgres, with the guard for organizations)', () => {
  let ds: DataSource;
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
    installMissingOrgFilterGuard(ds);
    await ds.getRepository(Organization).insert({ organizationId, name: 'retention', slug: `retention-${organizationId}` });
  });
  afterAll(async () => {
    await ds?.getRepository(Organization).delete({ organizationId });
    await ds?.destroy();
  });

  it('deletes the old ones that were dealt with, and no others', async () => {
    const old = new Date(Date.now() - 400 * 24 * 3600 * 1000);
    const add = async (title: string, more: Partial<Alert>) => {
      const { alertId } = await ds.getRepository(Alert).save(ds.getRepository(Alert).create({ organizationId, severity: AlertSeverityENUM.WARNING, kind: Object.values(AlertKindENUM)[0], source: AlertSourceENUM.FLOW, title, ...more }));
      await ds.query(`UPDATE "alerts" SET "createdAt" = $1 WHERE "alertId" = $2 AND "organizationId" = $3`, [title.startsWith('old') ? old : new Date(), alertId, organizationId]);
    };
    await add('old, resolved', { resolvedAt: old });
    await add('old, open', {});
    await add('old, critical', { resolvedAt: old, severity: AlertSeverityENUM.CRITICAL });
    await add('new, resolved', { resolvedAt: new Date() });

    expect(await new AlertsRetentionService(ds.getRepository(Alert)).pruneOnce()).toBeGreaterThanOrEqual(1);
    const left = await ds.getRepository(Alert).find({ where: { organizationId }, select: { title: true, organizationId: true } });
    expect(left.map((a) => a.title).sort()).toEqual(['new, resolved', 'old, critical', 'old, open']);
  });
});
