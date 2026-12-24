import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { Agent, AgentStatusENUM, Flow, Organization } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import { ENTITIES } from '../../entities.js';
import { buildPgConnection } from '../../shared/config/dbConnection.js';
import { AgentAuthService } from './agentAuth.service.js';
import { AgentsService } from './agents.service.js';

describe('AgentsService.delete (real Postgres)', () => {
  let ds: DataSource;
  let organizationId: string;
  const events = { emit: jest.fn() };

  beforeAll(async () => {
    ds = await new DataSource({ ...buildPgConnection('primary'), type: 'postgres', entities: ENTITIES, synchronize: false }).initialize();
    ({ organizationId } = await ds.getRepository(Organization).save({ name: 'agent-delete', slug: `agent-delete-${randomUUID()}` }));
  });

  afterAll(async () => {
    if (!ds?.isInitialized) return;
    await ds.query('DELETE FROM "flows" WHERE "organizationId" = $1', [organizationId]);
    await ds.query('DELETE FROM "agents" WHERE "organizationId" = $1', [organizationId]);
    await ds.query('DELETE FROM "organizations" WHERE "organizationId" = $1', [organizationId]);
    await ds.destroy();
  });

  it('a flow that uses the agent keeps it; one that was deleted does not (svc-004-11)', async () => {
    const agents = ds.getRepository(Agent);
    const flows = ds.getRepository(Flow);
    const service = new AgentsService(agents, agents, ds, events as never, new AgentAuthService(ds), {} as never, {} as never, {} as never);
    const { agentId } = await agents.save({ organizationId, name: 'a', status: AgentStatusENUM.ACTIVE } as Partial<Agent> as Agent);
    const { flowId } = await flows.save({ organizationId, name: 'uses it', executionTargetAgentId: agentId } as Partial<Flow> as Flow);

    await expect(service.delete(organizationId, agentId, randomUUID())).rejects.toBeInstanceOf(ConflictException);
    await flows.softDelete({ flowId, organizationId });
    await service.delete(organizationId, agentId, randomUUID());

    expect(await agents.countBy({ organizationId })).toBe(0);
    expect(await flows.findOneOrFail({ where: { flowId, organizationId }, withDeleted: true })).toMatchObject({ name: 'uses it', executionTargetAgentId: null });
    // An administrator can bring it back. It must not run in the cloud then by itself.
    await flows.restore({ flowId, organizationId });
    expect(await flows.findOneByOrFail({ flowId, organizationId })).toMatchObject({ isActive: false });
  });

  it('a flow that is just being set to the agent is waited for, and keeps it', async () => {
    const agents = ds.getRepository(Agent);
    const service = new AgentsService(agents, agents, ds, events as never, new AgentAuthService(ds), {} as never, {} as never, {} as never);
    const { agentId } = await agents.save({ organizationId, name: 'b', status: AgentStatusENUM.ACTIVE } as Partial<Agent> as Agent);
    const other = ds.createQueryRunner();
    await other.startTransaction();
    try {
      await other.manager.save(Flow, { organizationId, name: 'is set to it', executionTargetAgentId: agentId } as Partial<Flow> as Flow);
      const deletion = service.delete(organizationId, agentId, randomUUID()).then(
        () => 'deleted',
        (err: unknown) => err,
      );
      const isWaiting = async () => (await ds.query<unknown[]>(`SELECT 1 FROM pg_stat_activity WHERE "wait_event_type" = 'Lock' AND "query" LIKE '%"agents"%' AND "pid" <> pg_backend_pid()`)).length > 0;
      for (let i = 0; i < 100 && !(await isWaiting()); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(await isWaiting()).toBe(true);
      await other.commitTransaction();
      expect(await deletion).toBeInstanceOf(ConflictException);
      expect(await agents.countBy({ agentId, organizationId })).toBe(1);
    } finally {
      if (other.isTransactionActive) await other.rollbackTransaction();
      await other.release();
    }
  });
});
