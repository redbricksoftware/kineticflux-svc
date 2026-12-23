import { randomUUID } from 'node:crypto';
import { PlatformAuditLog } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import { ENTITIES } from '../../app.module.js';
import { MutationAuditConsumer } from './mutation-audit.consumer.js';

/** Needs the migrated test database, as `npm run test:int` has it. */
describe('MutationAuditConsumer (real Postgres)', () => {
  const secretRefId = randomUUID();
  let ds: DataSource;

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
  });
  afterAll(async () => {
    await ds?.getRepository(PlatformAuditLog).delete({ targetResourceId: secretRefId });
    await ds?.destroy();
  });

  it('keeps the row of an event whose actor is a part of the system, not a person (svc-969-01)', async () => {
    const logs = ds.getRepository(PlatformAuditLog);
    const consumer = new MutationAuditConsumer(logs);
    const person = randomUUID();
    for (const actorUserId of ['system-oauth-refresh', 'token-svc-provisioner', 'system', null, person]) await consumer.onSecretRefUpdated({ secretRefId, actorUserId });
    const rows = await logs.find({ where: { targetResourceId: secretRefId }, order: { createdAt: 'ASC' } });
    const system = ['00000000-0000-0000-0000-000000000000', 'SUPER_ADMIN'];
    expect(rows.map((r) => [r.actorUserId, r.actorRole])).toEqual([system, system, system, system, [person, 'UNKNOWN']]);
  });
});
