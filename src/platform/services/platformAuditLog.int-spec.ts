import { randomUUID } from 'node:crypto';
import { PlatformAuditLog } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import { ENTITIES } from '../../entities.js';
import { PlatformAuditLogService } from './platformAuditLog.service.js';

/**
 * Postgres keeps microseconds and a JS Date only milliseconds. Rows of one
 * transaction have the same time, so a cursor cut to milliseconds skipped them
 * at the border of a page (svc-086-01).
 */
describe('PlatformAuditLogService.listAuditLog on Postgres (svc-086-01)', () => {
  let ds: DataSource;
  const actorUserId = randomUUID();

  beforeAll(async () => {
    ds = await new DataSource({ type: 'postgres', host: process.env.DB_HOST, port: Number(process.env.DB_PORT), username: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME, entities: ENTITIES }).initialize();
  });
  afterAll(async () => {
    await ds.getRepository(PlatformAuditLog).delete({ actorUserId });
    await ds.destroy();
  });

  it('shows every row once when a page ends between two rows of one transaction', async () => {
    const sut = new PlatformAuditLogService(ds.getRepository(PlatformAuditLog), ds.getRepository(PlatformAuditLog));
    await ds.transaction(async (em) => {
      for (const action of ['a', 'b', 'c', 'd', 'e']) await sut.auditPlatformAction({ actorUserId, actorRole: 'SUPER_ADMIN', action }, em);
    });
    // Half a millisecond past a whole one, or the test could pass by chance.
    await ds.query(`UPDATE platform_audit_logs SET "createdAt" = date_trunc('milliseconds', "createdAt") + interval '500 microseconds' WHERE "actorUserId" = $1`, [actorUserId]);

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await sut.listAuditLog({ limit: 2, cursor, actorUserId });
      seen.push(...page.items.map((r) => r.action));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen.sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
  });
});
