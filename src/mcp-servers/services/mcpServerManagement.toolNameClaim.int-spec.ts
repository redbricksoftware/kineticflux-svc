/**
 * Real-Postgres integration coverage for the roulette fix
 * `2026-08-11-mcpserverman-1-2` — the cross-table MCP tool-name claim — which
 * the mocked unit suite cannot prove:
 *
 *  - The ARBITER is a DB constraint, not our code path.
 *    `uq_mstn_server_toolname` is what actually rejects a second flow claiming
 *    a name, and `assignFlow` now registers an admin's override in
 *    `mcp_server_tool_names` so that index covers override-vs-reservation
 *    races too. A unit test can only assert that we call `upsert`; only a real
 *    index raises the 23505.
 *
 *  - The two writes ROLL BACK TOGETHER. When the name claim loses, the
 *    `mcp_server_flows` row written moments earlier in the same transaction
 *    must not survive — otherwise the admin gets a 409 while the override
 *    silently persists. The mocked `manager.transaction` in the unit suite
 *    runs the callback inline and rolls nothing back, so it cannot see this.
 *
 *  - `resolveToolset` still resolves a pairing that now holds BOTH an override
 *    and a matching reservation to ONE name (no `_2` suffix from its own
 *    registry row) — the question the finding raised about whether an
 *    override-owned reservation breaks the builder.
 *
 * The race is reproduced as a GENUINE interleave: the competing reservation is
 * inserted from inside the `mcp_server_tool_names` pre-check read, i.e. exactly
 * in the window between "nothing holds this name" and our write — the window
 * `McpServerToolsetService.persistReservations` occupies on a concurrent
 * `tools/list`.
 *
 * Connects to the configured, migrated `kineticflux_svc_test` DB (mirrors
 * flow.service.roulette.int-spec.ts).
 */
import { config as loadEnv } from 'dotenv';
loadEnv();

import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Flow, FlowVersion, Organization, User, type FlowGraph } from '@kineticflux/shared-dto';
import { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { McpServerFlow } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.entity';
import { McpServerToolName } from '@kineticflux/shared-dto/mcp-server/mcpServerToolName.entity';
import { OAuthClient } from '@kineticflux/shared-dto/oauth/oauthClient.entity';
import { McpServerFlowKindENUM } from '@kineticflux/shared-dto/enums/mcpServerFlow.enum';
import { McpServerModeENUM } from '@kineticflux/shared-dto/enums/mcpServer.enum';
import { ENTITIES } from '../../app.module.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { OAuthClientService } from '../../oauth/services/oauthClient.service.js';
import { McpServerToolsetService } from './mcpServerToolset.service.js';
import { McpServerManagementService } from './mcpServerManagement.service.js';

const EMPTY_GRAPH: FlowGraph = { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };

let moduleRef: TestingModule;
let ds: DataSource;
let orgRepo: Repository<Organization>;
let userRepo: Repository<User>;
let flowRepo: Repository<Flow>;
let versionRepo: Repository<FlowVersion>;
let serverRepo: Repository<McpServer>;
let assignRepo: Repository<McpServerFlow>;
let toolNameRepo: Repository<McpServerToolName>;
let oauthClientRepo: Repository<OAuthClient>;

let orgId: string;
let userId: string;
let serverId: string;

/** Real toolset service — the builder under question, wired to the same repos. */
let toolset: McpServerToolsetService;

function makeSut(): { sut: McpServerManagementService; events: { emit: jest.Mock } } {
  const events = { emit: jest.fn().mockReturnValue(true) };
  const sut = new McpServerManagementService(
    serverRepo,
    serverRepo,
    assignRepo,
    assignRepo,
    toolNameRepo,
    toolNameRepo,
    flowRepo,
    versionRepo,
    oauthClientRepo,
    oauthClientRepo,
    toolset,
    // delete()/mintClient() are not exercised here.
    {} as unknown as OAuthClientService,
    events as unknown as KFEventEmitterV2,
  );
  return { sut, events };
}

/** An UNPUBLISHED flow — ineligible, so `resolveToolset` cannot see it. */
async function seedFlow(name: string): Promise<string> {
  const flow = await flowRepo.save(flowRepo.create({ organizationId: orgId, name }));
  return flow.flowId;
}

/** Stamp a published + callable interface, so `assertCallable` lets an INCLUDE through. */
async function publishFlow(flowId: string): Promise<void> {
  const version = await versionRepo.save(
    versionRepo.create({
      organizationId: orgId,
      flowId,
      versionNumber: 1,
      data: EMPTY_GRAPH,
      createdByUserId: userId,
      flowInterface: { inputs: [], outputs: [], hash: `h-${flowId}`, callable: true },
    }),
  );
  await flowRepo.update({ flowId }, { publishedVersionId: version.flowVersionId, draftVersionId: version.flowVersionId });
}

/** A published + callable flow, so `assertCallable` lets an INCLUDE through. */
async function seedCallableFlow(name: string): Promise<string> {
  const flowId = await seedFlow(name);
  await publishFlow(flowId);
  return flowId;
}

async function resolveNames(): Promise<string[]> {
  const server = await serverRepo.findOneOrFail({ where: { mcpServerId: serverId } });
  return (await toolset.resolveToolset(server)).map((t) => t.toolName);
}

async function reservationsFor(flowId: string): Promise<McpServerToolName[]> {
  return toolNameRepo.find({ where: { mcpServerId: serverId, flowId } });
}

beforeAll(async () => {
  moduleRef = await Test.createTestingModule({
    imports: [
      TypeOrmModule.forRoot({
        type: 'postgres',
        host: process.env.DB_HOST ?? 'localhost',
        port: Number(process.env.DB_PORT ?? 5432),
        username: process.env.DB_USER ?? 'postgres',
        password: process.env.DB_PASSWORD ?? 'postgres',
        database: process.env.DB_NAME ?? 'kineticflux_svc_test',
        entities: ENTITIES,
        synchronize: false,
        logging: false,
      }),
      TypeOrmModule.forFeature([Organization, User, Flow, FlowVersion, McpServer, McpServerFlow, McpServerToolName, OAuthClient]),
    ],
  }).compile();

  ds = moduleRef.get(DataSource);
  orgRepo = moduleRef.get(getRepositoryToken(Organization));
  userRepo = moduleRef.get(getRepositoryToken(User));
  flowRepo = moduleRef.get(getRepositoryToken(Flow));
  versionRepo = moduleRef.get(getRepositoryToken(FlowVersion));
  serverRepo = moduleRef.get(getRepositoryToken(McpServer));
  assignRepo = moduleRef.get(getRepositoryToken(McpServerFlow));
  toolNameRepo = moduleRef.get(getRepositoryToken(McpServerToolName));
  oauthClientRepo = moduleRef.get(getRepositoryToken(OAuthClient));

  toolset = new McpServerToolsetService(assignRepo, toolNameRepo, toolNameRepo, flowRepo, versionRepo);

  const suffix = randomUUID().slice(0, 8);
  const org = await orgRepo.save(orgRepo.create({ name: `roulette-mcpm-${suffix}`, slug: `roulette-mcpm-${suffix}` }));
  orgId = org.organizationId;
  const user = await userRepo.save(userRepo.create({ emailOrUserName: `roulette-mcpm-${suffix}@example.com`, name: 'Roulette McpMgmt' }));
  userId = user.userId;
}, 120_000);

afterAll(async () => {
  if (ds?.isInitialized) {
    // mcp_servers CASCADEs its flows + tool names; flows CASCADE their versions.
    await ds.query(`DELETE FROM "mcp_servers" WHERE "organizationId" = $1`, [orgId]).catch(() => undefined);
    await ds.query(`DELETE FROM "flows" WHERE "organizationId" = $1`, [orgId]).catch(() => undefined);
    await ds.query(`DELETE FROM "users" WHERE "userId" = $1`, [userId]).catch(() => undefined);
    await ds.query(`DELETE FROM "organizations" WHERE "organizationId" = $1`, [orgId]).catch(() => undefined);
  }
  await moduleRef?.close();
});

beforeEach(async () => {
  const server = await serverRepo.save(
    serverRepo.create({
      organizationId: orgId,
      name: 'Roulette MCP',
      slug: `roulette-${randomUUID().slice(0, 8)}`,
      mode: McpServerModeENUM.SELECTED,
      createdBy: userId,
    }),
  );
  serverId = server.mcpServerId;
});

afterEach(async () => {
  jest.restoreAllMocks();
  await ds.query(`DELETE FROM "mcp_servers" WHERE "organizationId" = $1`, [orgId]);
  await ds.query(`DELETE FROM "flows" WHERE "organizationId" = $1`, [orgId]);
});

describe('McpServerManagementService.assignFlow — cross-table tool-name claim (mcpserverman-1-2, real Postgres)', () => {
  it('registers an override in mcp_server_tool_names, so uq_mstn_server_toolname refuses a competing reservation for another flow', async () => {
    const flowA = await seedCallableFlow('Flow A');
    const flowB = await seedCallableFlow('Flow B');

    await makeSut().sut.assignFlow(orgId, serverId, flowA, { kind: McpServerFlowKindENUM.INCLUDE, toolName: 'shared_name' }, userId);

    expect(await reservationsFor(flowA)).toEqual([expect.objectContaining({ toolName: 'shared_name' })]);

    // The index — not our service code — is what stops flow B taking it.
    await expect(toolNameRepo.insert({ mcpServerId: serverId, flowId: flowB, toolName: 'shared_name' })).rejects.toMatchObject({ code: '23505' });
  });

  it('409s, rolls the override back, and leaves flow B still answering to its own name when a concurrent reservation lands between the pre-check and the write', async () => {
    const flowA = await seedCallableFlow('Flow A');
    // Flow B is the case reservations exist FOR: temporarily ineligible, so
    // `resolveToolset` (and therefore assignFlow's derived-name pre-check)
    // cannot see it, yet it still owns its advertised name.
    const flowB = await seedFlow('Flow B');
    await assignRepo.insert({ mcpServerId: serverId, flowId: flowB, kind: McpServerFlowKindENUM.INCLUDE, toolName: null, toolDescription: null, enabled: true });

    // Genuine interleave: the racing tools/list reserves the name for flow B in
    // the instant after assignFlow's reservation pre-check reads "free".
    const realFindOne = toolNameRepo.findOne.bind(toolNameRepo);
    jest.spyOn(toolNameRepo, 'findOne').mockImplementationOnce(async (options) => {
      const result = await realFindOne(options);
      await ds.query(`INSERT INTO "mcp_server_tool_names" ("mcpServerId","flowId","toolName") VALUES ($1,$2,$3)`, [serverId, flowB, 'contested']);
      return result;
    });

    const { sut, events } = makeSut();
    const call = sut.assignFlow(orgId, serverId, flowA, { kind: McpServerFlowKindENUM.INCLUDE, toolName: 'contested' }, userId);

    await expect(call).rejects.toBeInstanceOf(ConflictException);
    await expect(call).rejects.toMatchObject({ response: expect.objectContaining({ code: 'MCP_TOOL_NAME_CONFLICT' }) as Record<string, unknown> });

    // Both writes roll back together — a 409 must not leave the override
    // persisted, which is what happened when only mcp_server_flows was written.
    expect(await assignRepo.find({ where: { mcpServerId: serverId, flowId: flowA } })).toEqual([]);
    expect(await reservationsFor(flowA)).toEqual([]);
    expect(await reservationsFor(flowB)).toEqual([expect.objectContaining({ toolName: 'contested' })]);
    expect(events.emit).not.toHaveBeenCalled();

    // The client-facing harm, made observable: republish flow B and it comes
    // back under the name MCP clients saved. Before the fix flow A's override
    // committed, claimed `contested` first in assignToolNames, and flow B was
    // silently renamed to `contested_2`.
    await publishFlow(flowB);
    expect(await resolveNames()).toEqual(['contested']);
  });

  it("re-points the pairing's existing auto-assigned reservation instead of leaving it or duplicating it", async () => {
    const flowA = await seedCallableFlow('Flow A');
    await toolNameRepo.insert({ mcpServerId: serverId, flowId: flowA, toolName: 'flow_a' });

    await makeSut().sut.assignFlow(orgId, serverId, flowA, { kind: McpServerFlowKindENUM.INCLUDE, toolName: 'chosen_name' }, userId);

    expect(await reservationsFor(flowA)).toEqual([expect.objectContaining({ toolName: 'chosen_name' })]);
  });

  it('resolves a pairing holding BOTH an override and its matching reservation to ONE unsuffixed name', async () => {
    const flowA = await seedCallableFlow('Flow A');
    const { sut } = makeSut();
    await sut.assignFlow(orgId, serverId, flowA, { kind: McpServerFlowKindENUM.INCLUDE, toolName: 'chosen_name' }, userId);

    expect(await resolveNames()).toEqual(['chosen_name']);
  });

  it('releases the registry row when the override is cleared, so the flow draws a fresh derived name', async () => {
    const flowA = await seedCallableFlow('Flow A');
    const { sut } = makeSut();
    await sut.assignFlow(orgId, serverId, flowA, { kind: McpServerFlowKindENUM.INCLUDE, toolName: 'chosen_name' }, userId);

    await sut.assignFlow(orgId, serverId, flowA, { kind: McpServerFlowKindENUM.INCLUDE }, userId);

    expect(await reservationsFor(flowA)).toEqual([]);
    expect(await resolveNames()).toEqual(['flow_a']);
  });
});

describe('McpServerManagementService.removeFlow — registry release (mcpserverman-1-2, real Postgres)', () => {
  it('releases the registry row of an assignment that carried an override', async () => {
    const flowA = await seedCallableFlow('Flow A');
    const { sut } = makeSut();
    await sut.assignFlow(orgId, serverId, flowA, { kind: McpServerFlowKindENUM.INCLUDE, toolName: 'chosen_name' }, userId);

    await sut.removeFlow(orgId, serverId, flowA, userId);

    expect(await reservationsFor(flowA)).toEqual([]);
  });

  it('leaves an auto-assigned reservation standing when the removed assignment had no override', async () => {
    const flowA = await seedCallableFlow('Flow A');
    const { sut } = makeSut();
    await sut.assignFlow(orgId, serverId, flowA, { kind: McpServerFlowKindENUM.INCLUDE }, userId);
    // resolveToolset auto-assigns + persists the derived name.
    await resolveNames();
    expect(await reservationsFor(flowA)).toEqual([expect.objectContaining({ toolName: 'flow_a' })]);

    await sut.removeFlow(orgId, serverId, flowA, userId);

    expect(await reservationsFor(flowA)).toEqual([expect.objectContaining({ toolName: 'flow_a' })]);
  });

  it('404s a second remove without emitting, even though the pre-read already ran', async () => {
    const flowA = await seedCallableFlow('Flow A');
    const { sut, events } = makeSut();
    await sut.assignFlow(orgId, serverId, flowA, { kind: McpServerFlowKindENUM.INCLUDE }, userId);
    await sut.removeFlow(orgId, serverId, flowA, userId);
    events.emit.mockClear();

    await expect(sut.removeFlow(orgId, serverId, flowA, userId)).rejects.toThrow(/No flow assignment found/);
    expect(events.emit).not.toHaveBeenCalled();
  });
});
