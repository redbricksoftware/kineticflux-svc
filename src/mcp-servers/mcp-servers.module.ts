import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { McpServerFlow } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.entity';
import { FlowRun } from '@kineticflux/shared-dto/runs/flowRun.entity';
import { Flow } from '@kineticflux/shared-dto/runs/flow.entity';
import { FlowVersion } from '@kineticflux/shared-dto/runs/flowVersion.entity';
import { MembershipService } from '../organization/services/membership.service.js';
import { AuthModule } from '../auth/auth.module.js';
import { OrganizationModule } from '../organization/organization.module.js';
import { RunsModule } from '../runs/runs.module.js';
import { OauthModule } from '../oauth/oauth.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { McpServerToolsetService } from './services/mcpServerToolset.service.js';
import { RunTerminalWaiter } from './services/runTerminalWaiter.service.js';
import { McpServerDispatchService } from './services/mcpServerDispatch.service.js';
import { McpServerAuditService } from './services/mcpServerAudit.service.js';
import { mcpSubscribeRedisProvider } from './redis/mcpSubscribe.provider.js';

/**
 * Program D (virtual MCP servers / flow-as-tool) module — the toolset
 * derivation service (task 4), the DB-authoritative run terminal waiter /
 * hybrid sync bridge (task 6), and the `tools/call` dispatcher +
 * `kf_get_run_result` companion tool + audit (task 7). Remaining
 * controllers/transport land in later program D tasks; this wiring exists now
 * so those handlers can inject `McpServerDispatchService` the moment they do.
 *
 * `McpServer`, `FlowRun`, `Flow`, `FlowVersion` are read-only here
 * (list/attribution/toolset-derivation + run-result queries). Dependencies for
 * the dispatcher: `RunsModule` (RunsEnqueueService), `AuthModule` (UserService,
 * for MCP user-actor permission derivation), `OrganizationModule`
 * (MembershipService, re-exposed under the 'MembershipService' string token
 * mirroring OauthModule/McpModule); `OauthModule` for its exported
 * `McpServerLookupService`. `KFEventEmitterV2` is the audit sink's event bus
 * (the global EventEmitterModule.forRoot() in app.module backs it).
 */
@Module({
  imports: [TypeOrmModule.forFeature([McpServerFlow]), TypeOrmModule.forFeature([McpServerFlow, McpServer, FlowRun, Flow, FlowVersion], 'read'), AuthModule, OrganizationModule, RunsModule, OauthModule],
  providers: [McpServerToolsetService, RunTerminalWaiter, McpServerDispatchService, McpServerAuditService, KFEventEmitterV2, { provide: 'MembershipService', useExisting: MembershipService }, mcpSubscribeRedisProvider],
  controllers: [],
  exports: [McpServerToolsetService, RunTerminalWaiter, McpServerDispatchService, McpServerAuditService],
})
export class McpServersModule {}
