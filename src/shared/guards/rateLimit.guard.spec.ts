import { AppModule } from '../../app.module.js';
import { collectRoutes } from '../../../test-support/routeTable.js';
import { WORKS_WITHOUT_REDIS } from './rateLimit.guard.js';

describe('WorksWithoutRedis', () => {
  it('is on the two vault locks and nothing else: any other route would lose its rate limit when Redis is down', async () => {
    const marked = (await collectRoutes(AppModule)).filter((r) => Reflect.getMetadata(WORKS_WITHOUT_REDIS, r.handler) !== undefined).map((r) => `${r.method} ${r.path}`);
    expect(marked.sort()).toEqual(['POST /admin/organizations/:orgId/vault/lock', 'POST /organizations/:orgId/vault/lock']);
  });
});
