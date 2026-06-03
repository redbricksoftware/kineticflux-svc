// svc/src/agents/controllers/agentRuntime.controller.ts
import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation, ApiBody, ApiProperty, ApiPropertyOptional, ApiCreatedResponse, ApiForbiddenResponse, ApiNotFoundResponse } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsEnum, IsIn, IsNotEmpty, IsObject, IsOptional, IsString, IsUUID, MaxLength, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { AgentClaimStartDto, RunTerminalDto } from '@kineticflux/shared-dto';
import { CreateRunArtifactDTO } from '@kineticflux/shared-dto/run-artifact/dto/create-run-artifact.dto';
import type { RunArtifact } from '@kineticflux/shared-dto/run-artifact/run-artifact.entity';
import { AgentBearerGuard } from '../guards/agentBearer.guard.js';
import type { RequestWithAgent } from '../guards/agentBearer.guard.js';
import { AgentRuntimeService } from '../services/agentRuntime.service.js';
import type { AgentLogEntry } from '../services/agentRuntime.service.js';
import type { ResolvedConnectorCredentialsEnvelope } from '../../connectors/internal/connectorInstanceInternal.service.js';
import { Public } from '../../auth/decorators/public.decorator.js';

// ---------------------------------------------------------------------------
// Request/Response DTOs for the three new endpoints
// ---------------------------------------------------------------------------

class BatchArtifactsBody {
  @ApiProperty({
    description: 'Artifact records to create — one per file written by the run.',
    type: [CreateRunArtifactDTO],
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => CreateRunArtifactDTO)
  // NOTE: CreateRunArtifactDTO includes a `flowRunId` field (shared with the
  // internal route for structural parity / DTO reuse). For the agent path that
  // field is accepted but IGNORED — the URL `:flowRunId` path param is always
  // authoritative. AgentRuntimeService.batchCreateArtifacts passes the path param
  // to RunArtifactService.createBatch; dto.flowRunId is never read. See also
  // RunArtifactService.createBatch for the matching server-side note.
  records: CreateRunArtifactDTO[];
}

class BatchArtifactsResponse {
  @ApiProperty({ type: [Object], description: 'Created RunArtifact rows.' })
  artifacts: RunArtifact[];
}

/** Body for the resolve-credentials endpoint. */
export class AgentResolveCredentialsBody {
  @ApiProperty({
    description:
      'UUID of the ConnectorInstance whose credentials the agent needs. ' +
      'MUST be referenced by a CONNECTOR_INSTANCE input in the assigned run\'s flow graph; ' +
      'requests for unreferenced instances are rejected 403.',
    type: String,
    format: 'uuid',
    example: '6f1e2d3c-4b5a-4c6d-8e7f-0a1b2c3d4e5f',
  })
  @IsUUID()
  connectorInstanceId: string;
}

/** One log event in a batch POST to /log. */
export class AgentLogEntryDto implements AgentLogEntry {
  @ApiProperty({
    description: 'Vertex (node) id within the flow graph that emitted this log.',
    example: 'vertex-slack-send-1',
    type: String,
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  vertexId: string;

  @ApiProperty({
    description: 'Log severity level.',
    enum: ['debug', 'info', 'warn', 'error'],
    example: 'info',
  })
  @IsIn(['debug', 'info', 'warn', 'error'])
  level: 'debug' | 'info' | 'warn' | 'error';

  @ApiProperty({
    description: 'Human-readable log message. Capped to 1024 bytes server-side.',
    example: 'Sent 42 rows to Salesforce',
    type: String,
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(4096) // generous client-side limit; server enforces the tighter 1024-byte cap
  message: string;

  @ApiPropertyOptional({
    description: 'Structured metadata (e.g. row counts, timing). Capped to 4 KB server-side.',
    type: 'object',
    additionalProperties: true,
    example: { rowCount: 42, durationMs: 120 },
    nullable: true,
  })
  @IsOptional()
  @IsObject()
  meta?: Record<string, unknown>;
}

class BatchLogBody {
  @ApiProperty({ type: [AgentLogEntryDto], description: 'Log entries to publish (max 100).' })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => AgentLogEntryDto)
  entries: AgentLogEntryDto[];
}

@Controller('agent/runs')
@UseGuards(AgentBearerGuard)
@ApiTags('agent-runtime')
@ApiBearerAuth()
// Own auth (controller-scoped guard) or unauthenticated — exempt from the global auth pipeline.
@Public()
export class AgentRuntimeController {
  constructor(private readonly runtime: AgentRuntimeService) {}

  @Get(':flowRunId/snapshot')
  @ApiOperation({ summary: 'Get run snapshot for execution' })
  snapshot(@Param('flowRunId', ParseUUIDPipe) id: string, @Req() req: RequestWithAgent) {
    return this.runtime.getSnapshot(id, req.agent);
  }

  @Post(':flowRunId/start')
  @HttpCode(204)
  @ApiOperation({ summary: 'Claim and start a run' })
  start(@Param('flowRunId', ParseUUIDPipe) id: string, @Body() body: AgentClaimStartDto, @Req() req: RequestWithAgent) {
    return this.runtime.claimStart(id, req.agent, body);
  }

  @Post(':flowRunId/heartbeat')
  @HttpCode(204)
  @ApiOperation({ summary: 'Heartbeat for an in-progress run' })
  heartbeat(@Param('flowRunId', ParseUUIDPipe) id: string, @Req() req: RequestWithAgent) {
    return this.runtime.heartbeat(id, req.agent);
  }

  @Post(':flowRunId/terminal')
  @HttpCode(204)
  @ApiOperation({ summary: 'Report terminal status for a run' })
  terminal(@Param('flowRunId', ParseUUIDPipe) id: string, @Body() dto: RunTerminalDto, @Req() req: RequestWithAgent) {
    return this.runtime.applyTerminal(id, req.agent, dto);
  }

  @Get(':flowRunId/budget-check')
  @ApiOperation({ summary: 'Balance-only budget verdict for a run (on-prem agent)' })
  budgetCheck(@Param('flowRunId', ParseUUIDPipe) id: string, @Req() req: RequestWithAgent) {
    return this.runtime.budgetCheck(id, req.agent);
  }

  // ---------------------------------------------------------------------------
  // Wave 4.1b: agent artifact metadata upload
  // ---------------------------------------------------------------------------

  @Post(':flowRunId/artifacts')
  @HttpCode(201)
  @ApiOperation({
    summary: 'Batch-create artifact metadata records (agent)',
    description:
      'Called by the on-prem agent after artifact bytes are written to the destination. ' +
      'Mirrors POST /internal/runs/:id/artifacts (InternalRunnerGuard) but is authenticated ' +
      'via the agent session bearer and additionally scoped to the agent\'s assigned run. ' +
      'The orgId is always resolved server-side from the FlowRun row — it is never trusted ' +
      'from the request body.',
  })
  @ApiCreatedResponse({ type: BatchArtifactsResponse, description: 'Created artifact records.' })
  @ApiForbiddenResponse({ description: 'Run not assigned to this agent, or batch too large.' })
  @ApiNotFoundResponse({ description: 'FlowRun not found.' })
  async agentBatchCreateArtifacts(
    @Param('flowRunId', ParseUUIDPipe) flowRunId: string,
    @Body() body: BatchArtifactsBody,
    @Req() req: RequestWithAgent,
  ): Promise<BatchArtifactsResponse> {
    const artifacts = await this.runtime.batchCreateArtifacts(flowRunId, req.agent, body.records);
    return { artifacts };
  }

  // ---------------------------------------------------------------------------
  // Wave 4.1b: agent connector-credential resolution
  // ---------------------------------------------------------------------------

  @Post(':flowRunId/resolve-credentials')
  @ApiOperation({
    summary: 'Resolve connector-instance credentials for an agent run',
    description:
      'Returns a tagged `{ authType, creds }` envelope for a ConnectorInstance. ' +
      'SECURITY: the connectorInstanceId MUST be referenced by a CONNECTOR_INSTANCE input in the ' +
      'run\'s flow graph — requests for unreferenced instances are rejected with 403 to prevent ' +
      'a compromised agent from exfiltrating arbitrary org credentials. ' +
      'The lookup is also org-scoped (via the run\'s owning org) so a cross-org id 404s. ' +
      'Credential access is audit-logged (actor + run + connectorInstanceId; values are never logged).',
  })
  @ApiForbiddenResponse({ description: 'Run not assigned to this agent, or connectorInstanceId not referenced by the run graph.' })
  @ApiNotFoundResponse({ description: 'FlowRun not found, or ConnectorInstance not found in the run\'s org.' })
  agentResolveCredentials(
    @Param('flowRunId', ParseUUIDPipe) flowRunId: string,
    @Body() body: AgentResolveCredentialsBody,
    @Req() req: RequestWithAgent,
  ): Promise<ResolvedConnectorCredentialsEnvelope> {
    return this.runtime.resolveCredentials(flowRunId, req.agent, body.connectorInstanceId);
  }

  // ---------------------------------------------------------------------------
  // Wave 4.1b: agent component log sink
  // ---------------------------------------------------------------------------

  @Post(':flowRunId/log')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Deliver component log events from the agent to the run-events stream',
    description:
      'Publishes a batch of `log` RunEvent entries to the shared Redis run-events stream. ' +
      'The SSE gateway fans these out to any browser connections subscribed to the run, ' +
      'so agent run logs appear in the canvas run-viewer in real time. ' +
      'Ownership is verified (agent must own the run). ' +
      'Message text is capped at 1024 bytes and meta at 4 KB server-side.',
  })
  @ApiForbiddenResponse({ description: 'Run not assigned to this agent, or batch too large.' })
  @ApiNotFoundResponse({ description: 'FlowRun not found.' })
  async agentBatchLog(
    @Param('flowRunId', ParseUUIDPipe) flowRunId: string,
    @Body() body: BatchLogBody,
    @Req() req: RequestWithAgent,
  ): Promise<void> {
    await this.runtime.batchLog(flowRunId, req.agent, body.entries);
  }
}
