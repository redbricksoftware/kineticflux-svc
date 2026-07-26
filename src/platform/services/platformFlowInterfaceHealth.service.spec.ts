import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Flow, Trigger, TriggerKindENUM } from '@kineticflux/shared-dto';
import { FlowIoTypeENUM } from '@kineticflux/shared-dto/enums/flowIo.enum';
import { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { McpServerFlow } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.entity';
import { McpServerModeENUM } from '@kineticflux/shared-dto/enums/mcpServer.enum';
import { McpServerFlowKindENUM } from '@kineticflux/shared-dto/enums/mcpServerFlow.enum';
import { PlatformFlowInterfaceHealthService } from './platformFlowInterfaceHealth.service.js';

interface RawFlowRow {
  flowId: string;
  flowName: string;
  organizationId: string;
  organizationName: string;
  externalOrgId: string | null;
  publishedVersionId: string;
  flowInterface: unknown;
}

function row(overrides: Partial<RawFlowRow> = {}): RawFlowRow {
  return {
    flowId: 'flow-1',
    flowName: 'Flow One',
    organizationId: 'org-1',
    organizationName: 'Org One',
    externalOrgId: null,
    publishedVersionId: 'v-1',
    flowInterface: { inputs: [], outputs: [], hash: 'h', callable: true },
    ...overrides,
  };
}

/** A stamped interface whose declared type is no longer in the vocabulary. */
function brokenInterface(fieldName = 'bogus') {
  return { inputs: [{ name: fieldName, type: 'banana' as unknown as FlowIoTypeENUM, required: true }], outputs: [], hash: 'h', callable: true };
}

describe('PlatformFlowInterfaceHealthService', () => {
  const getRawMany = jest.fn();
  // Explicitly typed: every chainable stub returns `qb`, which TS cannot infer
  // from a self-referential object literal (TS7022).
  interface QbStub {
    innerJoin: jest.Mock;
    select: jest.Mock;
    addSelect: jest.Mock;
    where: jest.Mock;
    andWhere: jest.Mock;
    orderBy: jest.Mock;
    addOrderBy: jest.Mock;
    limit: jest.Mock;
    getRawMany: jest.Mock;
  }
  const qb: QbStub = {
    innerJoin: jest.fn(() => qb),
    select: jest.fn(() => qb),
    addSelect: jest.fn(() => qb),
    where: jest.fn(() => qb),
    andWhere: jest.fn(() => qb),
    orderBy: jest.fn(() => qb),
    addOrderBy: jest.fn(() => qb),
    limit: jest.fn(() => qb),
    getRawMany,
  };
  const flows = { createQueryBuilder: jest.fn(() => qb) };
  const triggers = { find: jest.fn() };
  const mcpServers = { find: jest.fn() };
  const mcpServerFlows = { find: jest.fn() };

  let service: PlatformFlowInterfaceHealthService;

  beforeEach(async () => {
    jest.clearAllMocks();
    triggers.find.mockResolvedValue([]);
    mcpServers.find.mockResolvedValue([]);
    mcpServerFlows.find.mockResolvedValue([]);
    const module = await Test.createTestingModule({
      providers: [
        PlatformFlowInterfaceHealthService,
        { provide: getRepositoryToken(Flow, 'read'), useValue: flows },
        { provide: getRepositoryToken(Trigger, 'read'), useValue: triggers },
        { provide: getRepositoryToken(McpServer, 'read'), useValue: mcpServers },
        { provide: getRepositoryToken(McpServerFlow, 'read'), useValue: mcpServerFlows },
      ],
    }).compile();
    service = module.get(PlatformFlowInterfaceHealthService);
  });

  it('lists only the flows whose published interface no longer derives', async () => {
    getRawMany.mockResolvedValueOnce([row({ flowId: 'flow-ok', flowName: 'Healthy' }), row({ flowId: 'flow-bad', flowName: 'Broken', flowInterface: brokenInterface('associateOid') })]);

    const { items, nextCursor } = await service.list({ limit: 50, cursor: null });

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ flowId: 'flow-bad', flowName: 'Broken', reason: 'SCHEMA_UNDERIVABLE', publishedVersionId: 'v-1' });
    expect(items[0].detail).toContain('associateOid');
    expect(nextCursor).toBeNull();
  });

  it('ignores non-callable flows — declaring no typed contract is not a defect', async () => {
    getRawMany.mockResolvedValueOnce([row({ flowId: 'flow-nc', flowInterface: { inputs: [], outputs: [], hash: 'h', callable: false } }), row({ flowId: 'flow-null', flowInterface: null })]);

    const { items } = await service.list({ limit: 50, cursor: null });

    expect(items).toEqual([]);
  });

  it('flags an enabled schedule pointed at a broken flow — those runs are silently not firing', async () => {
    getRawMany.mockResolvedValueOnce([row({ flowId: 'flow-bad', flowInterface: brokenInterface() })]);
    triggers.find.mockResolvedValue([{ triggerId: 't-1', flowId: 'flow-bad' }]);

    const { items } = await service.list({ limit: 50, cursor: null });

    expect(items[0].hasEnabledSchedule).toBe(true);
    expect(triggers.find).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ kind: TriggerKindENUM.SCHEDULE, enabled: true }) as Record<string, unknown> }));
  });

  it('counts the MCP servers that would have exposed the flow, mirroring resolveToolset candidate selection', async () => {
    getRawMany.mockResolvedValueOnce([row({ flowId: 'flow-bad', organizationId: 'org-1', flowInterface: brokenInterface() })]);
    mcpServers.find.mockResolvedValue([
      { mcpServerId: 's-all', organizationId: 'org-1', mode: McpServerModeENUM.ALL_EXCEPT },
      { mcpServerId: 's-all-excluded', organizationId: 'org-1', mode: McpServerModeENUM.ALL_EXCEPT },
      { mcpServerId: 's-sel-in', organizationId: 'org-1', mode: McpServerModeENUM.SELECTED },
      { mcpServerId: 's-sel-off', organizationId: 'org-1', mode: McpServerModeENUM.SELECTED },
      { mcpServerId: 's-sel-none', organizationId: 'org-1', mode: McpServerModeENUM.SELECTED },
    ]);
    mcpServerFlows.find.mockResolvedValue([
      { mcpServerId: 's-all-excluded', flowId: 'flow-bad', kind: McpServerFlowKindENUM.EXCLUDE, enabled: true },
      { mcpServerId: 's-sel-in', flowId: 'flow-bad', kind: McpServerFlowKindENUM.INCLUDE, enabled: true },
      { mcpServerId: 's-sel-off', flowId: 'flow-bad', kind: McpServerFlowKindENUM.INCLUDE, enabled: false },
    ]);

    const { items } = await service.list({ limit: 50, cursor: null });

    // s-all (ALL_EXCEPT, no carve-out) + s-sel-in (enabled INCLUDE). The excluded
    // ALL_EXCEPT server, the disabled INCLUDE, and the SELECTED server with no row
    // would never have exposed it.
    expect(items[0].affectedMcpServerCount).toBe(2);
  });

  it('returns a keyset cursor when the page fills and stops fetching', async () => {
    const broken = Array.from({ length: 3 }, (_, i) => row({ flowId: `flow-${i}`, flowInterface: brokenInterface() }));
    getRawMany.mockResolvedValueOnce(broken);

    const { items, nextCursor } = await service.list({ limit: 2, cursor: null });

    expect(items).toHaveLength(2);
    expect(nextCursor).toBe('org-1|flow-1');
    expect(getRawMany).toHaveBeenCalledTimes(1);
  });

  it('resumes strictly past the cursor', async () => {
    getRawMany.mockResolvedValueOnce([]);

    await service.list({ limit: 50, cursor: 'org-1|flow-1' });

    expect(qb.andWhere).toHaveBeenCalledWith(expect.stringContaining('f.organizationId > :ao'), { ao: 'org-1', af: 'flow-1' });
  });

  it('runs no impact queries when nothing is broken', async () => {
    getRawMany.mockResolvedValueOnce([row()]);

    const { items } = await service.list({ limit: 50, cursor: null });

    expect(items).toEqual([]);
    expect(triggers.find).not.toHaveBeenCalled();
    expect(mcpServers.find).not.toHaveBeenCalled();
  });
});
