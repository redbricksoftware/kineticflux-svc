import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { McpServerFlow } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.entity';
import { McpServerToolName } from '@kineticflux/shared-dto/mcp-server/mcpServerToolName.entity';
import { FlowRun } from '@kineticflux/shared-dto/runs/flowRun.entity';
import { Flow } from '@kineticflux/shared-dto/runs/flow.entity';
import { FlowVersion } from '@kineticflux/shared-dto/runs/flowVersion.entity';
import { OAuthClient } from '@kineticflux/shared-dto/oauth/oauthClient.entity';
import { MembershipService } from '../organization/services/membership.service.js';
import { AuthModule } from '../auth/auth.module.js';
import { OrganizationModule } from '../organization/organization.module.js';
import { RunsModule } from '../runs/runs.module.js';
import { OauthModule } from '../oauth/oauth.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { McpServerToolsetService } from './services/mcpServerToolset.service.js';
import { McpServerDispatchService } from './services/mcpServerDispatch.service.js';
import { McpServerAuditService } from './services/mcpServerAudit.service.js';
import { McpServerManagementService } from './services/mcpServerManagement.service.js';
import { McpServerRuntimeController } from './controllers/mcpServerRuntime.controller.js';
import { McpServerManagementController } from './controllers/mcpServerManagement.controller.js';
import { McpServerClientsController } from './controllers/mcpServerClients.controller.js';
import { PerActorMcpThrottlerGuard } from './guards/perActorMcp.throttler.guard.js';

/**
 * Program D (virtual MCP servers / flow-as-tool) module — the toolset
 * derivation service (task 4), the `tools/call` dispatcher +
 * `kf_get_run_result` companion tool + audit (task 7), and the runtime
 * transport controller + per-actor throttle (task 8) that mounts program C's
 * `McpOAuthGuard` at `/organizations/:orgId/mcp/:slug`.
 *
 * The DB-authoritative run terminal waiter / hybrid sync bridge (task 6) is NO
 * LONGER owned here: it moved to `RunsModule` when the editor's single-vertex
 * test-run endpoint became a second caller (decision D1). It arrives via the
 * `RunsModule` import below, alongside `RunsEnqueueService`.
 *
 * `McpServer`, `FlowRun`, `Flow`, `FlowVersion` are read-only here
 * (list/attribution/toolset-derivation + run-result queries). Dependencies for
 * the dispatcher: `RunsModule` (RunsEnqueueService + RunTerminalWaiter),
 * `AuthModule` (UserService,
 * for MCP user-actor permission derivation), `OrganizationModule`
 * (MembershipService, re-exposed under the 'MembershipService' string token
 * mirroring OauthModule/McpModule); `OauthModule` for its exported
 * `McpOAuthGuard` + `McpServerLookupService` (both consumed by
 * `McpServerRuntimeController`). `KFEventEmitterV2` is the audit sink's event
 * bus (the global EventEmitterModule.forRoot() in app.module backs it).
 * `PerActorMcpThrottlerGuard` is registered explicitly as a provider (unlike
 * its Assist-MCP sibling `PerUserMcpThrottlerGuard`, which relies on Nest's
 * implicit `@UseGuards()` component scanning) for clarity of intent.
 *
 * Task 9 (`McpServerManagementService`/`Controller`) needs a WRITER repo for
 * `McpServer` (the skeleton only registered it on 'read') alongside the
 * existing `McpServerFlow` writer, plus `OAuthClient` repos — used only to
 * READ the clients bound to a server (the pre-`delete()` disable enumeration
 * runs on the WRITER so a just-minted client still gets its audit
 * breadcrumb; list/ownership lookups stay on the replica). `OAuthClient` is
 * never WRITTEN here — mint/disable stay inside `OauthModule`'s exported
 * `OAuthClientService`.
 *
 * Task 10 (`McpServerClientsController`, mounted at
 * `/organizations/:orgId/mcp-servers/:id/clients`) reuses that same
 * READ-only `OAuthClient` repo (list, and the org+server-scoped ownership
 * check before revoke) plus `OAuthClientService` (mint/disable) — no new
 * repo or provider registration needed, both were already wired for task 9's
 * delete-cascade path.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([McpServerFlow, McpServer, McpServerToolName, OAuthClient]),
    TypeOrmModule.forFeature([McpServerFlow, McpServer, McpServerToolName, FlowRun, Flow, FlowVersion, OAuthClient], 'read'),
    AuthModule,
    OrganizationModule,
    RunsModule,
    OauthModule,
  ],
  providers: [
    McpServerToolsetService,
    McpServerDispatchService,
    McpServerAuditService,
    McpServerManagementService,
    KFEventEmitterV2,
    PerActorMcpThrottlerGuard,
    { provide: 'MembershipService', useExisting: MembershipService },
  ],
  controllers: [McpServerRuntimeController, McpServerManagementController, McpServerClientsController],
  exports: [McpServerToolsetService, McpServerDispatchService, McpServerAuditService, McpServerManagementService],
})
export class McpServersModule {}
