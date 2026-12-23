// svc/src/agents/controllers/agentRuntime.controller.ts
import { BadRequestException, Body, Controller, Get, Header, Headers, HttpCode, Param, ParseUUIDPipe, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation, ApiOkResponse, ApiProperty, ApiPropertyOptional, ApiCreatedResponse, ApiForbiddenResponse, ApiNoContentResponse, ApiNotFoundResponse } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsNotEmpty, IsObject, IsOptional, IsString, IsUUID, MaxLength, validate, ValidateNested } from 'class-validator';
import { plainToInstance, Type } from 'class-transformer';
import { AgentClaimStartDto, AgentProofDto, AgentSealedReplyDto, RunTerminalDto } from '@kineticflux/shared-dto';
import { AGENT_PROOF_HEADER, AGENT_SECRETS_HEADER, AGENT_SECRETS_VERSION } from '@kineticflux/shared-dto/agents/agentSecrets';
import { CreateRunArtifactDTO } from '@kineticflux/shared-dto/run-artifact/dto/create-run-artifact.dto';
import type { RunArtifact } from '@kineticflux/shared-dto/run-artifact/run-artifact.entity';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { AgentBearerGuard } from '../guards/agentBearer.guard.js';
import type { RequestWithAgent } from '../guards/agentBearer.guard.js';
import { AgentRuntimeService } from '../services/agentRuntime.service.js';
import { AgentSecretsService } from '../services/agentSecrets.service.js';
import { AGENT_THROTTLER_NAME, AgentThrottlerGuard } from '../guards/agent.throttler.guard.js';
import type { AgentLogEntry } from '../services/agentRuntime.service.js';
import type { ResolvedConnectorCredentialsEnvelope } from '../../connectors/internal/credentials/envelope.js';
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
  records!: CreateRunArtifactDTO[];
}

class BatchArtifactsResponse {
  @ApiProperty({ type: [Object], description: 'Created RunArtifact rows.' })
  artifacts!: RunArtifact[];
}

/** Body for the resolve-credentials endpoint. */
export class AgentResolveCredentialsBody {
  @ApiProperty({
    description: 'UUID of the ConnectorInstance whose credentials the agent needs. ' + "MUST be referenced by a CONNECTOR_INSTANCE input in the assigned run's flow graph; " + 'requests for unreferenced instances are rejected 403.',
    type: String,
    format: 'uuid',
    example: '6f1e2d3c-4b5a-4c6d-8e7f-0a1b2c3d4e5f',
  })
  @IsUUID()
  connectorInstanceId!: string;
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
  vertexId!: string;

  @ApiProperty({
    description: 'Log severity level.',
    enum: ['debug', 'info', 'warn', 'error'],
    example: 'info',
  })
  @IsIn(['debug', 'info', 'warn', 'error'])
  level!: 'debug' | 'info' | 'warn' | 'error';

  @ApiProperty({
    description: 'Human-readable log message. Capped to 1024 bytes server-side.',
    example: 'Sent 42 rows to Salesforce',
    type: String,
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(4096) // generous client-side limit; server enforces the tighter 1024-byte cap
  message!: string;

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

/** One assigned-run entry — mirrors the `run-assigned` SSE frame's data payload. */
class AssignedRunItem {
  @ApiProperty({
    description: 'FlowRun assigned to this agent and not yet claimed.',
    type: String,
    format: 'uuid',
    example: '2b9a1f6e-3c4d-4e5f-8a9b-0c1d2e3f4a5b',
  })
  flowRunId!: string;
}

class AssignedRunsResponse {
  @ApiProperty({
    type: [AssignedRunItem],
    description: 'Oldest-first, capped at 200. An agent past the cap gets the rest from the cloud dispatch sweep.',
  })
  items!: AssignedRunItem[];
}

class BatchLogBody {
  @ApiProperty({ type: [AgentLogEntryDto], description: 'Log entries to publish (max 100).' })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => AgentLogEntryDto)
  entries!: AgentLogEntryDto[];
}

const AGENT_ADDRESS_LIMIT = 6_000;

const addressOf = (req: RequestWithAgent): string => req.ip ?? req.socket?.remoteAddress ?? '';

/** The proof beside a body that belongs to an older contract. A broken one is not treated as none. */
async function proofFrom(header: string | undefined): Promise<AgentProofDto | undefined> {
  if (header === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));
  } catch {
    parsed = undefined;
  }
  const proof = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? plainToInstance(AgentProofDto, parsed) : undefined;
  if (!proof || (await validate(proof, { whitelist: true, forbidNonWhitelisted: true })).length > 0) throw new BadRequestException(`${AGENT_PROOF_HEADER} is not valid`);
  return proof;
}

@Controller('agent/runs')
@UseGuards(AgentBearerGuard, AgentThrottlerGuard)
// Per address only against floods from outside: all agents behind one address share it.
// What one agent may do, AgentThrottlerGuard says. (svc-001-04)
@Throttle({ default: { ttl: 60_000, limit: AGENT_ADDRESS_LIMIT } })
@ApiTags('agent-runtime')
@ApiBearerAuth()
// Own auth (controller-scoped guard) or unauthenticated — exempt from the global auth pipeline.
@Public()
export class AgentRuntimeController {
  constructor(
    private readonly runtime: AgentRuntimeService,
    private readonly secrets: AgentSecretsService,
  ) {}

  // ---------------------------------------------------------------------------
  // RW-RECON: reconnect reconciliation
  // ---------------------------------------------------------------------------

  /**
   * Declared BEFORE the `:flowRunId`-prefixed routes. Nest matches in
   * declaration order, and while no current sibling route would swallow a bare
   * `assigned` segment (they all carry a second segment), a future
   * `@Get(':flowRunId')` added above this line silently would.
   */
  @Get('assigned')
  @ApiOperation({
    summary: 'List runs assigned to this agent and not yet claimed',
    description:
      'Reconnect reconciliation. Dispatch is a push over SSE with no replay, so a `run-assigned` ' +
      'frame written while the agent was disconnected is lost. The agent calls this on every SSE ' +
      '`connected` (initial connect AND reconnect) and feeds each item through the same dispatch ' +
      'path a live `run-assigned` event uses. Each item carries the identical payload shape that ' +
      'SSE frame does. Read-only and idempotent — safe to call on every reconnect; a run the agent ' +
      'already holds is dropped by its own in-flight de-dup. ' +
      "Scoped to the bearer's agent id and organization; an agent can only ever see its own assignments.",
  })
  @ApiOkResponse({ type: AssignedRunsResponse, description: 'Unclaimed runs assigned to this agent.' })
  listAssignedRuns(@Req() req: RequestWithAgent): Promise<AssignedRunsResponse> {
    return this.runtime.listAssignedRuns(req.agent);
  }

  @Get(':flowRunId/snapshot')
  @ApiOperation({ summary: 'Get run snapshot for execution' })
  snapshot(@Param('flowRunId', ParseUUIDPipe) id: string, @Req() req: RequestWithAgent) {
    return this.runtime.getSnapshot(id, req.agent);
  }

  @Post(':flowRunId/start')
  @HttpCode(204)
  @ApiOperation({ summary: 'Claim and start a run' })
  start(@Param('flowRunId', ParseUUIDPipe) id: string, @Body() body: AgentClaimStartDto, @Req() req: RequestWithAgent, @Headers(AGENT_SECRETS_HEADER) secretsVersion?: string) {
    return this.runtime.claimStart(id, req.agent, body, secretsVersion === AGENT_SECRETS_VERSION);
  }

  @Post(':flowRunId/heartbeat')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Heartbeat for an in-progress run',
    description: 'Answers 204, or 200 with `{ cancelRequested: true }` once the user asked to cancel the run. The agent then stops the run and reports CANCELLED.',
  })
  @ApiOkResponse({ schema: { type: 'object', properties: { cancelRequested: { type: 'boolean', example: true } } }, description: 'The user asked to cancel this run.' })
  @ApiNoContentResponse({ description: 'Carry on.' })
  async heartbeat(@Param('flowRunId', ParseUUIDPipe) id: string, @Req() req: RequestWithAgent, @Res({ passthrough: true }) res: Response): Promise<{ cancelRequested: true } | undefined> {
    const { cancelRequested } = await this.runtime.heartbeat(id, req.agent);
    if (!cancelRequested) return undefined;
    res.status(200);
    return { cancelRequested };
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
      "via the agent session bearer and additionally scoped to the agent's assigned run. " +
      'The orgId is always resolved server-side from the FlowRun row — it is never trusted ' +
      'from the request body.',
  })
  @ApiCreatedResponse({ type: BatchArtifactsResponse, description: 'Created artifact records.' })
  @ApiForbiddenResponse({ description: 'Run not assigned to this agent, or batch too large.' })
  @ApiNotFoundResponse({ description: 'FlowRun not found.' })
  async agentBatchCreateArtifacts(@Param('flowRunId', ParseUUIDPipe) flowRunId: string, @Body() body: BatchArtifactsBody, @Req() req: RequestWithAgent): Promise<BatchArtifactsResponse> {
    const artifacts = await this.runtime.batchCreateArtifacts(flowRunId, req.agent, body.records);
    return { artifacts };
  }

  // ---------------------------------------------------------------------------
  // Wave 4.1b: agent connector-credential resolution
  // ---------------------------------------------------------------------------

  // Saved secrets of the run (D16). Never log the request or the reply.
  @Post(':flowRunId/secrets')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Throttle({ [AGENT_THROTTLER_NAME]: { ttl: 60_000, limit: 120 } })
  @ApiOperation({
    summary: 'Get the saved secrets of a run that this agent has just claimed',
    description:
      'svc works out which secrets the run uses. All of them come, encrypted to the one-time key in the request, or none. A refusal says only a code ' +
      '(AgentSecretsRefusalENUM): 409, 410 when the run is not claimed by this agent, 503 with Retry-After when it is worth trying again.',
  })
  @ApiOkResponse({ type: AgentSealedReplyDto })
  deliverSecrets(@Param('flowRunId', ParseUUIDPipe) flowRunId: string, @Body() body: AgentProofDto, @Req() req: RequestWithAgent): Promise<AgentSealedReplyDto> {
    return this.secrets.deliver(flowRunId, req.agent, body, addressOf(req));
  }

  // A read with a body, so 200. Without @HttpCode Nest answers a POST with 201,
  // which runners up to and including 2026-12 reject. (runner-001-01)
  @Post(':flowRunId/resolve-credentials')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Resolve connector-instance credentials for an agent run',
    description:
      'Returns a tagged `{ authType, creds }` envelope for a ConnectorInstance. ' +
      'SECURITY: the connectorInstanceId MUST be referenced by a CONNECTOR_INSTANCE input in the ' +
      "run's flow graph — requests for unreferenced instances are rejected with 403 to prevent " +
      'a compromised agent from exfiltrating arbitrary org credentials. ' +
      "The lookup is also org-scoped (via the run's owning org) so a cross-org id 404s. " +
      'Credential access is audit-logged (actor + run + connectorInstanceId; values are never logged).',
  })
  @ApiOkResponse({ description: 'The tagged `{ vendor?, authType, creds }` envelope. An agent with a key gets it encrypted as `{ enc, ciphertext }`, once the organization sends secrets to agents.' })
  @ApiForbiddenResponse({ description: 'Run not assigned to this agent, or connectorInstanceId not referenced by the run graph.' })
  @ApiNotFoundResponse({ description: "FlowRun not found, or ConnectorInstance not found in the run's org." })
  async agentResolveCredentials(
    @Param('flowRunId', ParseUUIDPipe) flowRunId: string,
    @Body() { connectorInstanceId }: AgentResolveCredentialsBody,
    @Req() req: RequestWithAgent,
    @Headers(AGENT_PROOF_HEADER) proof?: string,
  ): Promise<ResolvedConnectorCredentialsEnvelope | AgentSealedReplyDto> {
    return this.secrets.connectionCredentials(flowRunId, req.agent, connectorInstanceId, await proofFrom(proof), addressOf(req), () => this.runtime.resolveCredentials(flowRunId, req.agent, connectorInstanceId));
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
  async agentBatchLog(@Param('flowRunId', ParseUUIDPipe) flowRunId: string, @Body() body: BatchLogBody, @Req() req: RequestWithAgent): Promise<void> {
    await this.runtime.batchLog(flowRunId, req.agent, body.entries);
  }
}
