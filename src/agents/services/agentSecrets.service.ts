import { ConflictException, GoneException, HttpException, Inject, Injectable, Logger, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import type { Redis } from 'ioredis';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { AgentSecretDelivery, AgentSecretsRefusalENUM, AgentStatusENUM, FlowRun, OrgVaultStatusENUM, RunStatusENUM, SecretAccessLog } from '@kineticflux/shared-dto';
import type { AgentSealedReplyDto, AgentSecretsReply, FlowGraph } from '@kineticflux/shared-dto';
import { type AgentProof, agentReplyContext, type AgentRequestToSign, agentSigningText } from '@kineticflux/shared-dto/agents/agentSecrets';
import { SecretAccessActionENUM, SecretAccessActorTypeENUM, SecretAccessSourceENUM } from '@kineticflux/shared-dto/secrets/secretAccessLog.enum';
import { OrgVaultService } from '../../orgVault/services/orgVault.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';
import { isRunCancelRequested } from '../../shared/runCancelRequest.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import { isSignedWith } from '../agentKeys.js';
import { agentSecretsProblem, type AgentSecretsProblem, notEnrolled, secretsOf, VAULT_LOCKED_PROBLEM } from '../agentSecretsPolicy.js';
import type { AgentContext } from './agentAuth.service.js';
import { AgentReplySealer } from './agentReplySealer.service.js';
import { AgentRuntimeService } from './agentRuntime.service.js';

/** Secrets are for a run that has just begun. Later requests are not the agent's normal way. */
const CLAIMED_WITHIN = '2 minutes';
const MAX_DELIVERIES_PER_ATTEMPT = 3;
/** So many refusals within a minute are no accident. */
const REFUSALS_BEFORE_ALERT = 10;
const TRY_AGAIN_SECONDS = 5;

/** The run can never get its secrets like this, so it ends here, with a message that says what to do. */
const ENDS_THE_RUN: ReadonlySet<AgentSecretsRefusalENUM> = new Set([
  AgentSecretsRefusalENUM.AGENT_SECRETS_OFF,
  AgentSecretsRefusalENUM.AGENT_NOT_ENROLLED,
  AgentSecretsRefusalENUM.VAULT_LOCKED,
  AgentSecretsRefusalENUM.SECRET_NOT_ALLOWED,
  AgentSecretsRefusalENUM.SECRET_UNAVAILABLE,
]);

class Refused extends Error {
  constructor(readonly problem: AgentSecretsProblem) {
    super(problem.code);
  }
}

/** Somebody has stopped the run, and the agent does not know it yet. (svc-998-02) */
class Stopped extends Refused {
  constructor() {
    super({ code: AgentSecretsRefusalENUM.RUN_NOT_CLAIMED, message: 'The run was stopped.' });
  }
}

const refuse = (code: AgentSecretsRefusalENUM): never => {
  throw new Refused({ code, message: code });
};

interface AgentState {
  name: string;
  status: AgentStatusENUM;
  publicKey: string | null;
  enabled: boolean;
}

/**
 * Sends an on-prem agent the saved secrets of a run that it has claimed
 * (svc-003-03), and guards the credentials of connections in the same way.
 *
 * Every check reads the primary: the login of the agent may come from a cache that
 * is a minute old, and a replica may be behind. The checks run twice, before the
 * values are read and before they are sent, because reading them takes time in
 * which somebody can revoke the agent or lock the vault.
 *
 * The values are in no log, event, cache of this service or error. What was sent is
 * recorded before it is sent.
 */
@Injectable()
export class AgentSecretsService {
  private readonly logger = new Logger(AgentSecretsService.name);

  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    @InjectRepository(FlowRun) private readonly flowRuns: Repository<FlowRun>,
    @InjectRepository(SecretAccessLog) private readonly accessLogs: Repository<SecretAccessLog>,
    private readonly runtime: AgentRuntimeService,
    private readonly vault: OrgVaultService,
    private readonly sealer: AgentReplySealer,
    private readonly events: KFEventEmitterV2,
    @Inject(SHARED_REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  /** `POST /agent/runs/:flowRunId/secrets`. All of the secrets of the run, or none. */
  async deliver(flowRunId: string, agent: AgentContext, proof: AgentProof, ipAddress: string): Promise<AgentSealedReplyDto> {
    return this.recordingRefusals(flowRunId, agent, proof, ipAddress, async () => {
      const request: AgentRequestToSign = { ...proof, agentId: agent.agentId, flowRunId };
      // Before any value is read.
      if (!this.sealer.available) refuse(AgentSecretsRefusalENUM.TRY_AGAIN);
      await this.accept(request, proof.signature, agent);
      await this.assertNotStopped(flowRunId);

      const graph = await this.graphOf(flowRunId, agent);
      await this.assertAllowed(agent, graph);
      const inputs = secretsOf(graph);
      const { secrets } = await this.vault.resolveSecretsForRun(flowRunId, [...new Set(inputs.map((i) => i.secretRefId.toLowerCase()))], {
        boundOrganizationId: agent.organizationId,
        agent: { agentId: agent.agentId, ipAddress },
      });
      // Under the ids as the graph writes them: the agent looks them up like that.
      const reply: AgentSecretsReply = { secrets: Object.fromEntries(inputs.map(({ secretRefId }) => [secretRefId, secrets[secretRefId.toLowerCase()]])) };
      if (Object.values(reply.secrets).some((value) => value === undefined)) refuse(AgentSecretsRefusalENUM.SECRET_UNAVAILABLE);

      const sealed = await this.sealer.seal(proof.replyKey, agentReplyContext(request), JSON.stringify(reply));
      await this.assertClaimed(this.ds.manager, request, agent, false);
      await this.assertKey(this.ds.manager, request, proof.signature, agent);
      await this.assertAllowed(agent, graph);
      await this.assertNotStopped(flowRunId);
      return sealed;
    });
  }

  /**
   * The credentials of a connection, which the agent asks for whenever a step needs
   * them (D16, question 4). `read` gives them, after its own checks.
   *
   * An agent with a key must sign and gets them encrypted, once the organization has
   * turned the delivery on: a stolen session token is then not enough. One without a
   * key goes on as before, so that turning it on stops nobody who is at work.
   */
  async connectionCredentials<T extends object>(flowRunId: string, agent: AgentContext, connectorInstanceId: string, proof: AgentProof | undefined, ipAddress: string, read: () => Promise<T>): Promise<T | AgentSealedReplyDto> {
    const state = await this.stateOf(this.ds.manager, agent);
    if (state?.status !== AgentStatusENUM.ACTIVE) throw new UnauthorizedException('agent revoked');
    if (!state.enabled || !state.publicKey) {
      const credentials = await read();
      await this.recordConnection(flowRunId, agent, connectorInstanceId, ipAddress);
      return credentials;
    }
    return this.recordingRefusals(flowRunId, agent, proof, ipAddress, async () => {
      if (!proof) return refuse(AgentSecretsRefusalENUM.BAD_SIGNATURE);
      const request: AgentRequestToSign = { ...proof, agentId: agent.agentId, flowRunId, connectorInstanceId };
      if (!this.sealer.available) refuse(AgentSecretsRefusalENUM.TRY_AGAIN);
      await this.accept(request, proof.signature, agent);
      const secretRefId = await this.secretOfConnection(connectorInstanceId, agent);
      const credentials = await read();
      const sealed = await this.sealer.seal(proof.replyKey, agentReplyContext(request), JSON.stringify(credentials));
      await this.recordConnection(flowRunId, agent, connectorInstanceId, ipAddress);
      // As for saved secrets. A connection that was changed meanwhile is asked for again. (svc-998-03)
      await this.assertClaimed(this.ds.manager, request, agent, false);
      await this.assertKey(this.ds.manager, request, proof.signature, agent);
      if ((await this.secretOfConnection(connectorInstanceId, agent)) !== secretRefId) refuse(AgentSecretsRefusalENUM.TRY_AGAIN);
      return sealed;
    });
  }

  /** Checks who asks for what, and uses up the nonce. One request at a time per run, so that the count is right. */
  private async accept(request: AgentRequestToSign, signature: string, agent: AgentContext): Promise<void> {
    const { flowRunId, attempt, nonce, connectorInstanceId } = request;
    await this.ds.transaction(async (em) => {
      await this.assertKey(em, request, signature, agent);
      await this.assertClaimed(em, request, agent, true);
      const [{ count }]: Array<{ count: number }> = await em.query(`SELECT count(*)::int AS "count" FROM "agent_secret_deliveries" WHERE "flowRunId" = $1 AND "attempt" = $2 AND "organizationId" = $3 AND "connectorInstanceId" IS NULL`, [
        flowRunId,
        attempt,
        agent.organizationId,
      ]);
      if (connectorInstanceId === undefined && count >= MAX_DELIVERIES_PER_ATTEMPT) refuse(AgentSecretsRefusalENUM.ALREADY_DELIVERED);
      const added = await em
        .createQueryBuilder()
        .insert()
        .into(AgentSecretDelivery)
        .values({ flowRunId, nonce, attempt, agentId: agent.agentId, organizationId: agent.organizationId, connectorInstanceId: connectorInstanceId ?? null })
        .orIgnore()
        .returning('nonce')
        .execute();
      if ((added.raw as unknown[]).length === 0) refuse(AgentSecretsRefusalENUM.ALREADY_DELIVERED);
    });
    this.dropOld(agent);
  }

  private async stateOf(em: EntityManager, agent: AgentContext): Promise<AgentState | undefined> {
    const rows: AgentState[] = await em.query(
      `SELECT a."name", a."status", a."publicKey", o."agentSecretsEnabled" AS "enabled" FROM "agents" a JOIN "organizations" o ON o."organizationId" = a."organizationId" AND o."deletedDate" IS NULL
        WHERE a."organizationId" = $1 AND a."agentId" = $2`,
      [agent.organizationId, agent.agentId],
    );
    return rows[0];
  }

  private async assertKey(em: EntityManager, request: AgentRequestToSign, signature: string, agent: AgentContext): Promise<void> {
    const state = await this.stateOf(em, agent);
    // As the login does it: the agent stops asking.
    if (state?.status !== AgentStatusENUM.ACTIVE) throw new UnauthorizedException('agent revoked');
    if (!state.publicKey) throw new Refused(notEnrolled(state.name));
    if (!isSignedWith(state.publicKey, agentSigningText(request), signature)) refuse(AgentSecretsRefusalENUM.BAD_SIGNATURE);
  }

  /** This agent runs this attempt. For secrets it has also just begun, `lock` or not. */
  private async assertClaimed(em: EntityManager, { flowRunId, attempt, connectorInstanceId }: AgentRequestToSign, agent: AgentContext, lock: boolean): Promise<void> {
    const rows: Array<{ fresh: boolean }> = await em.query(
      `SELECT "startedAt" > now() - interval '${CLAIMED_WITHIN}' AS "fresh" FROM "flow_runs"
        WHERE "flowRunId" = $1 AND "organizationId" = $2 AND "executionTargetAgentId" = $3 AND "workerId" = $4 AND "attempt" = $5 AND "status" = $6${lock ? ' FOR UPDATE' : ''}`,
      [flowRunId, agent.organizationId, agent.agentId, `agent:${agent.agentId}`, attempt, RunStatusENUM.RUNNING],
    );
    if (rows.length === 0 || (connectorInstanceId === undefined && !rows[0].fresh)) refuse(AgentSecretsRefusalENUM.RUN_NOT_CLAIMED);
  }

  /** One that was stopped before its first step gets nothing. Without Redis nobody knows, so the agent asks again. */
  private async assertNotStopped(flowRunId: string): Promise<void> {
    const stopped = await isRunCancelRequested(this.redis, flowRunId).catch((err: unknown) => {
      this.logger.warn(`cancel request of run ${flowRunId} could not be read: ${(err as Error).message}`);
      return refuse(AgentSecretsRefusalENUM.TRY_AGAIN);
    });
    if (stopped) throw new Stopped();
  }

  /** Null for one that needs no secret, undefined when it is gone. Refuses while the vault is locked. */
  private async secretOfConnection(connectorInstanceId: string, agent: AgentContext): Promise<string | null | undefined> {
    const [row]: Array<{ secretRefId: string | null; vault: OrgVaultStatusENUM | null }> = await this.ds.query(
      `SELECT c."secretRefId", v."status" AS "vault" FROM "connector_instances" c LEFT JOIN "organization_vaults" v ON v."organizationId" = c."organizationId"
        WHERE c."connectorInstanceId" = $1 AND c."organizationId" = $2 AND c."deletedDate" IS NULL`,
      [connectorInstanceId, agent.organizationId],
    );
    if (row?.secretRefId && row.vault === OrgVaultStatusENUM.LOCKED) throw new Refused(VAULT_LOCKED_PROBLEM);
    return row?.secretRefId;
  }

  private async assertAllowed(agent: AgentContext, graph: FlowGraph): Promise<void> {
    const problem = await agentSecretsProblem(this.ds.manager, agent.organizationId, agent.agentId, graph);
    if (problem) throw new Refused(problem);
  }

  /** What this run executes: its own graph, cut to the target of a partial run. */
  private async graphOf(flowRunId: string, agent: AgentContext): Promise<FlowGraph> {
    const graph = await this.runtime.executedGraph(flowRunId, agent);
    return graph ?? refuse(AgentSecretsRefusalENUM.RUN_NOT_CLAIMED);
  }

  /** The secret of a connection, for the list of what this agent has received. No record, no credentials. */
  private async recordConnection(flowRunId: string, agent: AgentContext, connectorInstanceId: string, ipAddress: string): Promise<void> {
    const rows: Array<{ secretRefId: string | null }> = await this.ds.query(`SELECT "secretRefId" FROM "connector_instances" WHERE "connectorInstanceId" = $1 AND "organizationId" = $2`, [connectorInstanceId, agent.organizationId]);
    if (!rows[0]?.secretRefId) return;
    await this.record(flowRunId, agent, ipAddress, { secretRefId: rows[0].secretRefId, succeeded: true });
  }

  private async record(flowRunId: string, agent: AgentContext, ipAddress: string, entry: Partial<SecretAccessLog>): Promise<void> {
    await this.accessLogs.save({
      organizationId: agent.organizationId,
      actorType: SecretAccessActorTypeENUM.AGENT,
      actorId: agent.agentId,
      flowRunId,
      action: SecretAccessActionENUM.READ,
      source: SecretAccessSourceENUM.SVC,
      ...(ipAddress ? { ipAddress } : {}),
      ...entry,
    } as SecretAccessLog);
  }

  /** Runs `body`; a refusal is recorded, counted and answered with nothing but its code. */
  private async recordingRefusals<T>(flowRunId: string, agent: AgentContext, proof: AgentProof | undefined, ipAddress: string, body: () => Promise<T>): Promise<T> {
    try {
      return await body();
    } catch (err) {
      if (err instanceof UnauthorizedException) throw err;
      const problem = problemOf(err);
      if (!problem) throw err;
      const { code, message, secretRefId } = problem;
      try {
        await this.record(flowRunId, agent, ipAddress, { succeeded: false, errorReason: code, ...(secretRefId ? { secretRefId } : {}) });
      } catch (recordErr) {
        this.logger.error(`refusal ${code} for run ${flowRunId} could not be recorded: ${(recordErr as Error).message}`);
      }
      if (code !== AgentSecretsRefusalENUM.TRY_AGAIN) await this.countRefusal(flowRunId, agent, code);
      if (err instanceof Stopped && proof) await this.runtime.cancelClaimedRun(flowRunId, agent, proof.attempt);
      if (ENDS_THE_RUN.has(code) && proof) await this.runtime.failClaimedRun(flowRunId, agent, { type: 'secret_unavailable', message }, proof.attempt);
      throw answerTo(code);
    }
  }

  private async countRefusal(flowRunId: string, agent: AgentContext, code: AgentSecretsRefusalENUM): Promise<void> {
    KFMetrics.agentSecretsRefused.add(1, { code });
    this.logger.warn(`secrets refused: agent=${agent.agentId} org=${agent.organizationId} run=${flowRunId} code=${code}`);
    try {
      const key = `kf:agent-secrets-refused:${agent.agentId}`;
      const [[, count]] = (await this.redis.multi().incr(key).expire(key, 60, 'NX').exec()) as [[Error | null, number], unknown];
      if (count !== REFUSALS_BEFORE_ALERT) return;
      this.logger.error(`ALERT agent ${agent.agentId} of org ${agent.organizationId} was refused secrets ${count} times within a minute, last with ${code}`);
      this.events.emit('agent.secrets_refused', { agentId: agent.agentId, organizationId: agent.organizationId, count, code });
    } catch (err) {
      this.logger.warn(`refusals of agent ${agent.agentId} could not be counted: ${(err as Error).message}`);
    }
  }

  /** Nonces of attempts that are long over. A run that still goes on keeps its own. Not awaited: the next request tries again. */
  private dropOld({ agentId, organizationId }: AgentContext): void {
    this.ds
      .query(
        `DELETE FROM "agent_secret_deliveries" d WHERE d."agentId" = $1 AND d."organizationId" = $2 AND d."createdAt" < now() - interval '2 days'
          AND NOT EXISTS (SELECT 1 FROM "flow_runs" r WHERE r."flowRunId" = d."flowRunId" AND r."organizationId" = d."organizationId" AND r."status" IN ('QUEUED', 'RUNNING'))`,
        [agentId, organizationId],
      )
      .catch((err: unknown) => this.logger.warn(`old deliveries of agent ${agentId} were not deleted: ${(err as Error).message}`));
  }
}

/** What an error of the vault means for the agent. Undefined for one that is none of its business: a bug, or a database that is down. */
function problemOf(err: unknown): AgentSecretsProblem | undefined {
  if (err instanceof Refused) return err.problem;
  if (!(err instanceof HttpException)) return undefined;
  const body = err.getResponse();
  const code = typeof body === 'string' ? body : ((body as { code?: string }).code ?? err.message);
  if (code === 'VAULT_LOCKED') return VAULT_LOCKED_PROBLEM;
  if (err.getStatus() >= 500) return { code: AgentSecretsRefusalENUM.TRY_AGAIN, message: 'Secrets could not be read. Try again shortly.' };
  if (code === 'SECRET_VALUE_MISSING' || code === 'SECRET_REF_NOT_FOUND') {
    return { code: AgentSecretsRefusalENUM.SECRET_UNAVAILABLE, message: 'A step uses a secret that has no value any more. Give it a new value.' };
  }
  return undefined;
}

/** Never 401 or 403: the agent takes those for the end of its session, and stops. */
function answerTo(code: AgentSecretsRefusalENUM): HttpException {
  const body = { code, message: code };
  if (code === AgentSecretsRefusalENUM.TRY_AGAIN) return Object.assign(new ServiceUnavailableException(body), { retryAfterSeconds: TRY_AGAIN_SECONDS });
  if (code === AgentSecretsRefusalENUM.RUN_NOT_CLAIMED) return new GoneException(body);
  return new ConflictException(body);
}
