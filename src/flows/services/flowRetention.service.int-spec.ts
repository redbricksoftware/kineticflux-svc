import { randomUUID } from 'node:crypto';
import { DataSource, type Repository } from 'typeorm';
import { Flow, Organization } from '@kineticflux/shared-dto';
import { ENTITIES } from '../../entities.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';
import { FlowRetentionService } from './flowRetention.service.js';

/** On the migrated test database. */
describe('FlowRetentionService', () => {
  let ds: DataSource;
  let flows: Repository<Flow>;
  let organizationId: string;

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
    flows = ds.getRepository(Flow);
    ({ organizationId } = await ds.getRepository(Organization).save({ name: 'retention', slug: `retention-${randomUUID()}` }));
  });
  afterAll(async () => {
    await ds.query(`DELETE FROM "flows" WHERE "organizationId" = $1`, [organizationId]);
    await ds.query(`DELETE FROM "organizations" WHERE "organizationId" = $1`, [organizationId]);
    await ds.destroy();
  });

  const deletedDaysAgo = async (days: number): Promise<string> => {
    const { flowId } = await flows.save({ organizationId, name: `deleted ${days} days ago` });
    await ds.query(`UPDATE "flows" SET "deletedDate" = now() - $2 * interval '1 day' WHERE "flowId" = $1`, [flowId, days]);
    return flowId;
  };

  it('deletes what is expired, but not a flow that was restored after the list was read (svc-059-13)', async () => {
    const [expired, recent, restored] = [await deletedDaysAgo(200), await deletedDaysAgo(5), await deletedDaysAgo(200)];
    const emit = jest.fn();
    // The replica has not seen the restore yet.
    const replica = {
      createQueryBuilder: (alias: string) => {
        const qb = flows.createQueryBuilder(alias).setParameter('organizationId', organizationId);
        const getMany = qb.getMany.bind(qb);
        qb.getMany = async () => {
          qb.andWhere('f.organizationId = :organizationId');
          const rows = await getMany();
          await flows.restore({ flowId: restored });
          return rows;
        };
        return qb;
      },
    } as unknown as Repository<Flow>;
    const service = new FlowRetentionService(flows, replica, { emit } as unknown as KFEventEmitterV2, {} as RedisLeaderLockService);

    expect(await service.hardDeleteExpired()).toEqual({ deleted: 1 });
    const left = await flows.find({ where: { organizationId }, withDeleted: true, select: { flowId: true } });
    expect(left.map((f) => f.flowId).sort()).toEqual([recent, restored].sort());
    expect(emit.mock.calls).toEqual([['flow.hard_deleted', expect.objectContaining({ flowId: expired })]]);
  });
});
