import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module.js';

/**
 * Fresh-DB migration rehearsal for Program D (virtual MCP servers) task 3:
 * `AddMcpServerPermissions1780280001000`, `CreateMcpServerFlows1780280002000`,
 * `AddFlowRunMcpServerId1780280003000`.
 *
 * AppModule boot itself IS the rehearsal — `TypeOrmModule.forRoot({
 * migrationsRun: true, migrations: MIGRATIONS })` (src/app.module.ts) runs
 * every registered migration against the real test DB before `app.init()`
 * resolves, exactly the pattern `community-templates.e2e-spec.ts` documents
 * ("AppModule boot itself is a correctness proof — it runs RbacSeed + every
 * migration against the test DB"). This suite then asserts the resulting
 * schema directly via `information_schema` / `pg_catalog`, independent of
 * TypeORM's entity mapping, so a wrong migration statement fails loudly here
 * even if the shared-dto entity shape would otherwise paper over it.
 *
 * Run: `NODE_ENV=test DB_NAME=kineticflux_svc_test DB_READ_NAME=kineticflux_svc_test
 * npm run test:e2e -- migrations-mcp-servers` (svc's actual e2e DB convention —
 * see package.json `test:e2e`; the *_svc_test suffix, not a bare `kineticflux_test`).
 */
describe('MCP servers — migration rehearsal (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    ds = moduleRef.get(DataSource);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('creates the mcp_server_flows table with the expected columns', async () => {
    const rows: Array<{ column_name: string }> = await ds.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'mcp_server_flows'`);
    const cols = rows.map((r) => r.column_name);
    expect(cols).toEqual(expect.arrayContaining(['mcpServerFlowId', 'mcpServerId', 'flowId', 'kind', 'toolName', 'toolDescription', 'enabled', 'createdAt', 'updatedAt']));
  });

  it('creates the mcp_server_flow_kind_enum type with exactly INCLUDE and EXCLUDE', async () => {
    const rows: Array<{ enumlabel: string }> = await ds.query(`SELECT e.enumlabel FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid WHERE t.typname = 'mcp_server_flow_kind_enum'`);
    expect(rows.map((r) => r.enumlabel).sort()).toEqual(['EXCLUDE', 'INCLUDE']);
  });

  it('creates the FK constraints to mcp_servers and flows', async () => {
    const rows: Array<{ conname: string }> = await ds.query(`SELECT conname FROM pg_constraint WHERE conrelid = '"mcp_server_flows"'::regclass AND contype = 'f'`);
    expect(rows.length).toBe(2);
  });

  it('creates the partial-unique and supporting indexes on mcp_server_flows', async () => {
    const rows: Array<{ indexname: string }> = await ds.query(`SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'mcp_server_flows'`);
    const names = rows.map((r) => r.indexname);
    expect(names).toEqual(expect.arrayContaining(['uq_msf_server_flow', 'uq_msf_server_toolname', 'idx_msf_server']));
  });

  it('adds flow_runs.mcpServerId as a nullable uuid column', async () => {
    const rows: Array<{ data_type: string; is_nullable: string }> = await ds.query(`SELECT data_type, is_nullable FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'flow_runs' AND column_name = 'mcpServerId'`);
    expect(rows).toHaveLength(1);
    expect(rows[0].data_type).toBe('uuid');
    expect(rows[0].is_nullable).toBe('YES');
  });

  it('creates idx_flow_runs_mcp_server on the (partitioned) flow_runs table', async () => {
    const rows: Array<{ indexname: string }> = await ds.query(`SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'flow_runs' AND indexname = 'idx_flow_runs_mcp_server'`);
    expect(rows).toHaveLength(1);
  });

  it('adds MCP_SERVER_READ and MCP_SERVER_MANAGE to the permission_enum type', async () => {
    const rows: Array<{ enumlabel: string }> = await ds.query(`SELECT e.enumlabel FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid WHERE t.typname = 'permission_enum'`);
    const labels = rows.map((r) => r.enumlabel);
    expect(labels).toEqual(expect.arrayContaining(['MCP_SERVER_READ', 'MCP_SERVER_MANAGE']));
  });

  it('records all three new migrations as applied', async () => {
    const rows: Array<{ name: string }> = await ds.query(`SELECT name FROM migrations WHERE name IN ('AddMcpServerPermissions1780280001000','CreateMcpServerFlows1780280002000','AddFlowRunMcpServerId1780280003000')`);
    expect(rows.map((r) => r.name).sort()).toEqual(['AddFlowRunMcpServerId1780280003000', 'AddMcpServerPermissions1780280001000', 'CreateMcpServerFlows1780280002000']);
  });
});
