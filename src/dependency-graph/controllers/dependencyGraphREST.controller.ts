import { BadRequestException, Controller, Get, Param, ParseEnumPipe, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AtlasPageDTO, EdgesWithNamesDTO, NodeTypeENUM, PermissionENUM, ReconcileResultDTO } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { RequirePermissions } from '../../auth/decorators/permissions.decorator.js';
import { DependencyGraphService } from '../services/dependencyGraph.service.js';

@ApiTags('Dependency Graph')
@ApiBearerAuth()
@Controller('organizations/:orgId/dependency-graph')
@UseGuards(AccessTokenGuard, PermissionsRESTGuard)
export class DependencyGraphRESTController {
  constructor(private readonly service: DependencyGraphService) {}

  @Get('atlas')
  @RequirePermissions(PermissionENUM.ORG_DEPENDENCY_GRAPH_READ)
  @ApiOperation({ summary: 'Paginated org dependency graph (nodes + edges)' })
  async atlas(@Param('orgId', ParseUUIDPipe) orgId: string, @Query('nodeType') nodeType?: string, @Query('cursor') cursor?: string, @Query('limit') limit?: string): Promise<AtlasPageDTO> {
    // Validate each comma-separated nodeType against the enum instead of a blind
    // `as NodeTypeENUM[]` cast — an unknown value is a client error (400), not a
    // silently-ignored filter (PATTERN-QUERYVALIDATE / W16).
    let nf: NodeTypeENUM[] | undefined;
    if (nodeType) {
      const allowed = new Set<string>(Object.values(NodeTypeENUM));
      const parts = nodeType
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const invalid = parts.filter((p) => !allowed.has(p));
      if (invalid.length > 0) {
        throw new BadRequestException(`Invalid nodeType value(s): ${invalid.join(', ')}`);
      }
      nf = parts.length > 0 ? (parts as NodeTypeENUM[]) : undefined;
    }
    const lim = Math.min(Math.max(parseInt(limit ?? '100', 10), 1), 500);
    return this.service.buildOrgAtlas({ organizationId: orgId, nodeTypeFilter: nf, cursor, limit: lim });
  }

  @Get('inbound')
  @RequirePermissions(PermissionENUM.ORG_DEPENDENCY_GRAPH_READ)
  @ApiOperation({ summary: 'List edges pointing AT the given target' })
  async inbound(@Param('orgId', ParseUUIDPipe) orgId: string, @Query('targetType', new ParseEnumPipe(NodeTypeENUM)) targetType: NodeTypeENUM, @Query('targetId', ParseUUIDPipe) targetId: string): Promise<EdgesWithNamesDTO> {
    const edges = await this.service.findInboundEdges({ organizationId: orgId, targetType, targetId });
    const refs: Array<{ type: NodeTypeENUM; id: string }> = [{ type: targetType, id: targetId }];
    for (const e of edges) {
      refs.push({ type: e.sourceType, id: e.sourceId });
      refs.push({ type: e.targetType, id: e.targetId });
    }
    const names = await this.service.resolveNodeNames(orgId, refs);
    return { edges, nodeNames: Object.fromEntries(names) };
  }

  @Get('outbound')
  @RequirePermissions(PermissionENUM.ORG_DEPENDENCY_GRAPH_READ)
  @ApiOperation({ summary: 'List edges originating FROM the given source' })
  async outbound(@Param('orgId', ParseUUIDPipe) orgId: string, @Query('sourceType', new ParseEnumPipe(NodeTypeENUM)) sourceType: NodeTypeENUM, @Query('sourceId', ParseUUIDPipe) sourceId: string): Promise<EdgesWithNamesDTO> {
    const edges = await this.service.findOutboundEdges({ organizationId: orgId, sourceType, sourceId });
    const refs: Array<{ type: NodeTypeENUM; id: string }> = [{ type: sourceType, id: sourceId }];
    for (const e of edges) {
      refs.push({ type: e.sourceType, id: e.sourceId });
      refs.push({ type: e.targetType, id: e.targetId });
    }
    const names = await this.service.resolveNodeNames(orgId, refs);
    return { edges, nodeNames: Object.fromEntries(names) };
  }

  @Post('reconcile')
  @RequirePermissions(PermissionENUM.ORG_DEPENDENCY_GRAPH_ADMIN)
  @ApiOperation({ summary: "Force-reconcile this org's dependency graph (manual)" })
  async reconcile(@Param('orgId', ParseUUIDPipe) orgId: string): Promise<ReconcileResultDTO> {
    return this.service.reconcileOrg(orgId);
  }
}
