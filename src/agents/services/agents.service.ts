// svc/src/agents/services/agents.service.ts
import { ConflictException, Inject, Injectable, NotFoundException, Optional, UnauthorizedException } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import type { Redis } from 'ioredis';
import { DataSource, IsNull, QueryFailedError, Repository } from 'typeorm';
import { randomBytes } from 'node:crypto';
import * as argon2 from 'argon2';
import {
  Agent,
  AgentStatusENUM,
  Flow,
  CreateAgentDto,
  AgentDeliveredSecretDto,
  AgentEnrolmentCodeResponseDto,
  AgentEnrolRequestDto,
  AgentEnrolResponseDto,
  AgentRegistrationResponseDto,
  AgentRegisterRequestDto,
  AgentRegisterResponseDto,
  Organization,
  SecretAccessLog,
  SecretRef,
} from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import { SseSlotAccountingService } from '../../shared/sse/sseSlotAccounting.service.js';
import { agentSseSlotsKey } from '../../shared/sse/sseSlots.constants.js';
import { AgentDetailDTO } from '../dto/agentDetail.dto.js';
import { announceAgentChange, publishAgentChangeRedis } from '../agentChanges.js';
import { agentEnrolmentText } from '@kineticflux/shared-dto/agents/agentSecrets';
import { SecretAccessActorTypeENUM } from '@kineticflux/shared-dto/secrets/secretAccessLog.enum';
import { isSignedWith, keyFingerprint } from '../agentKeys.js';
import type { AgentSecretDeliveryDTO } from '../dto/agentSecretDelivery.dto.js';
import { type AgentContext, AgentAuthService, deriveLookupKey } from './agentAuth.service.js';
import { AgentReplySealer } from './agentReplySealer.service.js';

const SSE_BASE_URL = process.env.SVC_PUBLIC_URL ?? 'http://localhost:3000';
const OTT_EXPIRY_MS = 60 * 60 * 1000; // 1 hour

const AGENT_ONE_PER_ORG_MESSAGE = 'An agent already exists for this organization. Revoke or delete it first.';

function generateToken(): string {
  return randomBytes(32).toString('hex'); // 64-char hex
}

/**
 * Narrow a thrown value to a Postgres unique-violation (SQLSTATE 23505) as
 * TypeORM surfaces it — same shape mcpServerManagement.service.ts's
 * `isUniqueViolation` checks.
 */
function isUniqueViolation(err: unknown): boolean {
  return err instanceof QueryFailedError && (err as QueryFailedError & { code?: string }).code === '23505';
}

/** What the person who asks may do. */
export interface AgentCaller {
  managesSecrets?: boolean;
}

@Injectable()
export class AgentsService {
  constructor(
    @InjectRepository(Agent) private readonly agents: Repository<Agent>,
    @InjectRepository(Agent, 'read') private readonly agentsRead: Repository<Agent>,
    @InjectDataSource() private readonly ds: DataSource,
    private readonly events: KFEventEmitterV2,
    private readonly auth: AgentAuthService,
    private readonly sseSlots: SseSlotAccountingService,
    @InjectRepository(SecretAccessLog, 'read') private readonly accessLogsRead: Repository<SecretAccessLog>,
    private readonly sealer: AgentReplySealer,
    @Optional() @Inject(SHARED_REDIS_CLIENT) private readonly redis?: Redis,
  ) {}

  // -----------------------------------------------------------------------
  // CRUD
  // -----------------------------------------------------------------------

  async create(orgId: string, dto: CreateAgentDto, actorUserId: string, caller: AgentCaller = {}): Promise<AgentRegistrationResponseDto> {
    // One-per-org fast path: reject if any active or pending agent already
    // exists. This pre-check alone is a TOCTOU race (SVC-BUG-004) — two
    // concurrent creates can both observe count=0 and both proceed to
    // save() — so it exists purely for the common-case descriptive 409
    // without a round trip to hit the DB constraint. The authoritative guard
    // is the partial unique index `UQ_agents_org_active_pending`
    // (migration 1780510000000), enforced below.
    const existing = await this.agents.count({
      where: [
        { organizationId: orgId, status: AgentStatusENUM.ACTIVE },
        { organizationId: orgId, status: AgentStatusENUM.PENDING_REGISTRATION },
      ],
    });
    if (existing > 0) {
      throw new ConflictException(AGENT_ONE_PER_ORG_MESSAGE);
    }

    const ott = generateToken();
    const hash = await argon2.hash(ott, { type: argon2.argon2id });
    const expiry = new Date(Date.now() + OTT_EXPIRY_MS);

    // `UQ_agents_org_active_pending` (migration 1780510000000) is the only
    // unique index on this table besides the uuidv7 PK, so a 23505 here is
    // always a concurrent create winning the race the pre-check above cannot
    // close — translate it to the SAME 409 body rather than surfacing a 500.
    let agent: Agent;
    try {
      agent = await this.agents.save({
        organizationId: orgId,
        name: dto.name,
        description: dto.description ?? null,
        egressIpAllowlist: dto.egressIpAllowlist ?? null,
        status: AgentStatusENUM.PENDING_REGISTRATION,
        registrationTokenHash: hash,
        registrationTokenExpiresAt: expiry,
        registrationBringsKey: caller.managesSecrets === true,
      } as Partial<Agent>);
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ConflictException(AGENT_ONE_PER_ORG_MESSAGE);
      }
      throw err;
    }

    this.events.emit('agent.created', {
      agentId: agent.agentId,
      organizationId: orgId,
      actor: { userId: actorUserId },
    });

    return {
      agentId: agent.agentId,
      registrationToken: ott,
      registrationTokenExpiresAt: expiry,
      // Token is a placeholder — the live OTT lives only in `registrationToken`
      // above. Embedding ott here would bypass name-based logger redaction since
      // 'cliCommand' is not a recognised credential field name.
      cliCommand: `kf-worker agent register --agent-id ${agent.agentId} --registration-token <REGISTRATION_TOKEN> --cloud-url <URL>`,
    };
  }

  async list(orgId: string): Promise<AgentDetailDTO[]> {
    const rows = await this.agentsRead.find({
      where: { organizationId: orgId },
      order: { standardFields: { createdDate: 'DESC' } },
    });
    const live = await this.sseSlots.liveMembers(agentSseSlotsKey(orgId));
    return rows.map((a) => this.toDetail(a, live));
  }

  async findOne(orgId: string, agentId: string): Promise<AgentDetailDTO> {
    const agent = await this.agentsRead.findOne({
      where: { agentId, organizationId: orgId },
    });
    if (!agent) throw new NotFoundException(`Agent ${agentId} not found`);
    return this.toDetail(agent, await this.sseSlots.liveMembers(agentSseSlotsKey(orgId)));
  }

  async delete(orgId: string, agentId: string, actorUserId: string): Promise<void> {
    await this.ds.transaction(async (em) => {
      // Locked, so that no flow is set to it meanwhile.
      const agent = await em.findOne(Agent, { where: { agentId, organizationId: orgId }, select: { agentId: true }, lock: { mode: 'pessimistic_write' } });
      if (!agent) throw new NotFoundException(`Agent ${agentId} not found`);

      const mine = { organizationId: orgId, executionTargetAgentId: agentId };
      const refs = await em.count(Flow, { where: mine });
      if (refs > 0) {
        throw new ConflictException(`Cannot delete agent: ${refs} flow(s) reference it. Update those flows first.`);
      }
      // Those that are left are deleted flows, which are kept for 90 days (svc-004-11). One that comes back must not
      // run in the cloud until a person has turned it on: the agent may be there to keep its data out of it.
      await em.update(Flow, mine, { executionTargetAgentId: null, isActive: false });
      await em.delete(Agent, { agentId, organizationId: orgId });
    });
    this.auth.invalidate(agentId);
    await announceAgentChange(this.ds, { kind: 'deleted', agentId });
    await publishAgentChangeRedis(this.redis, { kind: 'deleted', agentId });

    this.events.emit('agent.deleted', {
      agentId,
      organizationId: orgId,
      actor: { userId: actorUserId },
    });
  }

  // -----------------------------------------------------------------------
  // Token management
  // -----------------------------------------------------------------------

  async regenerateRegistrationToken(orgId: string, agentId: string, actorUserId: string, caller: AgentCaller = {}): Promise<AgentRegistrationResponseDto> {
    const agent = await this.agents.findOne({ where: { agentId, organizationId: orgId } });
    if (!agent) throw new NotFoundException(`Agent ${agentId} not found`);
    if (agent.status !== AgentStatusENUM.PENDING_REGISTRATION) {
      throw new ConflictException(`Registration token can only be regenerated when status is PENDING_REGISTRATION. Current status: ${agent.status}`);
    }

    const ott = generateToken();
    const hash = await argon2.hash(ott, { type: argon2.argon2id });
    const expiry = new Date(Date.now() + OTT_EXPIRY_MS);

    // Not after a registration that came in between: it has used the old token already.
    const { affected } = await this.agents.update(
      { agentId, organizationId: orgId, status: AgentStatusENUM.PENDING_REGISTRATION },
      { registrationTokenHash: hash, registrationTokenExpiresAt: expiry, registrationBringsKey: caller.managesSecrets === true },
    );
    if (affected === 0) throw new ConflictException('The agent has been registered in the meantime.');

    this.events.emit('agent.registration_token_regenerated', {
      agentId,
      organizationId: orgId,
      actor: { userId: actorUserId },
    });

    return {
      agentId,
      registrationToken: ott,
      registrationTokenExpiresAt: expiry,
      // Token is a placeholder — the live OTT lives only in `registrationToken`
      // above. Embedding ott here would bypass name-based logger redaction since
      // 'cliCommand' is not a recognised credential field name.
      cliCommand: `kf-worker agent register --agent-id ${agentId} --registration-token <REGISTRATION_TOKEN> --cloud-url <URL>`,
    };
  }

  async revoke(orgId: string, agentId: string, actorUserId: string): Promise<void> {
    const agent = await this.agents.findOne({ where: { agentId, organizationId: orgId } });
    if (!agent) throw new NotFoundException(`Agent ${agentId} not found`);

    await this.agents.update(
      { agentId, organizationId: orgId },
      {
        status: AgentStatusENUM.REVOKED,
        sessionTokenHash: null,
        tokenLookupKey: null,
        enrolmentCodeHash: null,
        enrolmentCodeExpiresAt: null,
        // A registration that is still running must not bring the agent back.
        registrationTokenHash: null,
        registrationTokenExpiresAt: null,
      },
    );
    this.auth.invalidate(agentId);
    await announceAgentChange(this.ds, { kind: 'revoked', agentId });
    await publishAgentChangeRedis(this.redis, { kind: 'revoked', agentId });

    this.events.emit('agent.revoked', {
      agentId,
      organizationId: orgId,
      actor: { userId: actorUserId },
    });
  }

  async rotateSessionToken(orgId: string, agentId: string, actorUserId: string): Promise<{ sessionToken: string }> {
    const agent = await this.agents.findOne({ where: { agentId, organizationId: orgId } });
    if (!agent) throw new NotFoundException(`Agent ${agentId} not found`);
    if (agent.status !== AgentStatusENUM.ACTIVE) {
      throw new ConflictException(`Session token can only be rotated when agent is ACTIVE. Current status: ${agent.status}`);
    }

    const sessionToken = generateToken();
    const hash = await argon2.hash(sessionToken, { type: argon2.argon2id });

    await this.agents.update(
      { agentId, organizationId: orgId },
      {
        sessionTokenHash: hash,
        tokenLookupKey: deriveLookupKey(sessionToken),
      },
    );
    this.auth.invalidate(agentId);
    // The stream of the token before ends at its next ping, which checks the token.
    await announceAgentChange(this.ds, { kind: 'token_rotated', agentId });
    await publishAgentChangeRedis(this.redis, { kind: 'token_rotated', agentId });

    this.events.emit('agent.sessionrotated', {
      agentId,
      organizationId: orgId,
      actor: { userId: actorUserId },
    });

    return { sessionToken };
  }

  // -----------------------------------------------------------------------
  // Registration (unauthenticated — cross-org by design)
  // -----------------------------------------------------------------------

  /**
   * `sentKey` counts only with a token that somebody who manages secrets has made: whoever
   * brings in a key gets the secrets of the runs. Otherwise the answer names no key, the
   * agent works without one, and an enrolment code can give it one later. (svc-998-01)
   */
  async register(dto: AgentRegisterRequestDto, sourceIp: string, sentKey?: string): Promise<AgentRegisterResponseDto> {
    // Cross-org PK lookup — caller is unauthenticated, org not yet known
    const OPAQUE_401 = new UnauthorizedException('Invalid agent or registration token');

    const agent = await this.ds.manager.findOne(Agent, {
      where: { agentId: dto.agentId },
    });
    if (!agent) throw OPAQUE_401;

    if (agent.status !== AgentStatusENUM.PENDING_REGISTRATION) {
      throw OPAQUE_401;
    }

    if (!agent.registrationTokenHash) {
      throw OPAQUE_401;
    }

    // Check expiry BEFORE argon2.verify to avoid spending CPU on a stale token
    // (timing side-channel: an attacker should not be able to extend their
    // verification window by submitting expired tokens repeatedly).
    if (!agent.registrationTokenExpiresAt || agent.registrationTokenExpiresAt < new Date()) {
      throw OPAQUE_401;
    }

    let tokenOk: boolean;
    try {
      tokenOk = await argon2.verify(agent.registrationTokenHash, dto.registrationToken);
    } catch {
      tokenOk = false;
    }
    if (!tokenOk) throw OPAQUE_401;
    const publicKey = agent.registrationBringsKey === true ? sentKey : undefined;
    // Finds no deleted one. (svc-973-05)
    if (!(await this.ds.manager.existsBy(Organization, { organizationId: agent.organizationId }))) throw OPAQUE_401;

    const sessionToken = generateToken();
    const sessionHash = await argon2.hash(sessionToken, { type: argon2.argon2id });

    // The token is used up in the statement that registers the agent. Of two requests with
    // the same token only one gets a session, and none after a revoke. (svc-004-07)
    const { affected } = await this.agents.update(
      { agentId: dto.agentId, organizationId: agent.organizationId, status: AgentStatusENUM.PENDING_REGISTRATION, registrationTokenHash: agent.registrationTokenHash },
      {
        status: AgentStatusENUM.ACTIVE,
        ...(publicKey === undefined ? {} : { publicKey, publicKeyEnrolledAt: new Date() }),
        registrationTokenHash: null,
        registrationTokenExpiresAt: null,
        sessionTokenHash: sessionHash,
        tokenLookupKey: deriveLookupKey(sessionToken),
        lastConnectedFromIp: sourceIp,
        lastConnectedAt: new Date(),
      },
    );
    if (affected === 0) throw OPAQUE_401;

    const enrolled = publicKey === undefined ? {} : { keyFingerprint: keyFingerprint(publicKey) };
    this.events.emit('agent.registered', {
      agentId: agent.agentId,
      organizationId: agent.organizationId,
      sourceIp,
      ...enrolled,
    });

    return {
      agentId: agent.agentId,
      sessionToken,
      // Must match the real route: AgentStreamController is @Controller('agent')
      // + @Get('stream') => /agent/stream. The agent is identified by its bearer
      // session token, not a path segment; the old /agents/:agentId/stream URL
      // did not exist and every agent that trusted it got a 404 on connect.
      sseUrl: `${SSE_BASE_URL}/agent/stream`,
      ...enrolled,
    };
  }

  // -----------------------------------------------------------------------
  // Saved secrets for agents (D16)
  // -----------------------------------------------------------------------

  /** A one-time code with which an agent that is registered already enrols its key, or a new one in place of it. */
  async createEnrolmentCode(orgId: string, agentId: string, actorUserId: string): Promise<AgentEnrolmentCodeResponseDto> {
    const enrolmentCode = generateToken();
    const enrolmentCodeHash = await argon2.hash(enrolmentCode, { type: argon2.argon2id });
    const enrolmentCodeExpiresAt = new Date(Date.now() + OTT_EXPIRY_MS);
    const { affected } = await this.agents.update({ agentId, organizationId: orgId, status: AgentStatusENUM.ACTIVE }, { enrolmentCodeHash, enrolmentCodeExpiresAt });
    if (affected === 0) {
      if (!(await this.agents.existsBy({ agentId, organizationId: orgId }))) throw new NotFoundException(`Agent ${agentId} not found`);
      throw new ConflictException('Only an active agent can be enrolled. A new agent sends its key when it registers.');
    }
    this.events.emit('agent.enrolment_code_created', { agentId, organizationId: orgId, actor: { userId: actorUserId } });
    return { agentId, enrolmentCode, enrolmentCodeExpiresAt, cliCommand: 'kf-worker agent enrol --code <ENROLMENT_CODE>' };
  }

  /** Takes the session of the agent and the code of an administrator: neither alone changes the key. */
  async enrol({ agentId, organizationId }: AgentContext, dto: AgentEnrolRequestDto): Promise<AgentEnrolResponseDto> {
    const invalid = new ConflictException({ code: 'ENROLMENT_CODE_INVALID', message: 'The code is wrong, used or older than an hour. Ask an administrator for a new one.' });
    const agent = await this.agents.findOne({ where: { agentId, organizationId, status: AgentStatusENUM.ACTIVE } });
    if (!agent?.enrolmentCodeHash || !agent.enrolmentCodeExpiresAt || agent.enrolmentCodeExpiresAt < new Date()) throw invalid;
    if (!isSignedWith(dto.publicKey, agentEnrolmentText(agentId, dto.enrolmentCode, dto.publicKey), dto.signature)) {
      throw new ConflictException({ code: 'ENROLMENT_KEY_INVALID', message: 'The key does not fit the signature.' });
    }
    if (!(await argon2.verify(agent.enrolmentCodeHash, dto.enrolmentCode).catch(() => false))) throw invalid;
    const { affected } = await this.agents.update(
      { agentId, organizationId, status: AgentStatusENUM.ACTIVE, enrolmentCodeHash: agent.enrolmentCodeHash },
      { publicKey: dto.publicKey, publicKeyEnrolledAt: new Date(), enrolmentCodeHash: null, enrolmentCodeExpiresAt: null },
    );
    if (affected === 0) throw invalid;
    const fingerprint = keyFingerprint(dto.publicKey);
    this.events.emit('agent.key_enrolled', { agentId, organizationId, keyFingerprint: fingerprint });
    return { keyFingerprint: fingerprint };
  }

  /**
   * The way back to an agent that does not sign (svc-998-05): it then gets connection
   * credentials as before, and no saved secrets. A code that is still out is void as well.
   */
  async removeKey(orgId: string, agentId: string, actorUserId: string): Promise<void> {
    const agent = await this.agents.findOne({ where: { agentId, organizationId: orgId }, select: { agentId: true, publicKey: true } });
    if (!agent) throw new NotFoundException(`Agent ${agentId} not found`);
    await this.agents.update({ agentId, organizationId: orgId }, { publicKey: null, publicKeyEnrolledAt: null, enrolmentCodeHash: null, enrolmentCodeExpiresAt: null, registrationBringsKey: false });
    if (!agent.publicKey) return;
    this.events.emit('agent.key_removed', { agentId, organizationId: orgId, keyFingerprint: keyFingerprint(agent.publicKey), actor: { userId: actorUserId } });
  }

  /** From the primary: whoever has just changed it sees the change. */
  async secretDelivery(orgId: string): Promise<AgentSecretDeliveryDTO> {
    const organization = await this.ds.manager.findOne(Organization, { where: { organizationId: orgId }, select: { organizationId: true, agentSecretsEnabled: true } });
    if (!organization) throw new NotFoundException(`Organization ${orgId} not found`);
    const agentsWithoutKey = await this.agents.find({ where: { organizationId: orgId, status: AgentStatusENUM.ACTIVE, publicKey: IsNull() }, select: { agentId: true, name: true } });
    return { enabled: organization.agentSecretsEnabled === true, available: this.sealer.available, agentsWithoutKey: agentsWithoutKey.map(({ agentId, name }) => ({ agentId, name })) };
  }

  async setSecretDelivery(orgId: string, enabled: boolean, actorUserId: string): Promise<AgentSecretDeliveryDTO> {
    if (enabled && !this.sealer.available) throw new ConflictException({ code: 'AGENT_SECRETS_UNAVAILABLE', message: 'Secrets cannot be sent to agents yet.' });
    const { affected } = await this.ds.manager.update(Organization, { organizationId: orgId }, { agentSecretsEnabled: enabled });
    if (affected === 0) throw new NotFoundException(`Organization ${orgId} not found`);
    this.events.emit('agent.secret_delivery_changed', { organizationId: orgId, enabled, actor: { userId: actorUserId } });
    return this.secretDelivery(orgId);
  }

  /** What this agent has received, also of connections: what to change when it was revoked. Kept when the agent or a secret is deleted. */
  async deliveredSecrets(orgId: string, agentId: string): Promise<AgentDeliveredSecretDto[]> {
    const rows = await this.accessLogsRead
      .createQueryBuilder('log')
      .leftJoin(SecretRef, 'secret', 'secret."secretRefId" = log."secretRefId" AND secret."organizationId" = log."organizationId"')
      .select('log."secretRefId"', 'secretRefId')
      .addSelect('max(secret."name")', 'name')
      .addSelect('min(log."createdAt")', 'firstDeliveredAt')
      .addSelect('max(log."createdAt")', 'lastDeliveredAt')
      .addSelect('count(*)::int', 'deliveries')
      .addSelect('(array_agg(log."flowRunId" ORDER BY log."createdAt" DESC))[1]', 'lastFlowRunId')
      .where('log."organizationId" = :orgId AND log."actorId" = :agentId AND log."actorType" = :agent AND log."flowRunId" IS NOT NULL AND log."succeeded" AND log."secretRefId" IS NOT NULL', {
        orgId,
        agentId,
        agent: SecretAccessActorTypeENUM.AGENT,
      })
      .groupBy('log."secretRefId"')
      .orderBy('max(log."createdAt")', 'DESC')
      .getRawMany<AgentDeliveredSecretDto>();
    return rows;
  }

  // -----------------------------------------------------------------------
  // Internal helpers
  // -----------------------------------------------------------------------

  private toDetail(a: Agent, live: Set<string> | null): AgentDetailDTO {
    return {
      agentId: a.agentId,
      organizationId: a.organizationId,
      name: a.name,
      description: a.description ?? undefined,
      status: a.status,
      connected: live?.has(a.agentId),
      lastConnectedAt: a.lastConnectedAt ?? undefined,
      lastConnectedFromIp: a.lastConnectedFromIp ?? undefined,
      lastDisconnectedAt: a.lastDisconnectedAt ?? undefined,
      runsMaxConcurrent: a.runsMaxConcurrent,
      egressIpAllowlist: a.egressIpAllowlist ?? undefined,
      keyFingerprint: a.publicKey ? keyFingerprint(a.publicKey) : null,
      keyEnrolledAt: a.publicKeyEnrolledAt ?? null,
      createdDate: a.standardFields.createdDate!,
      updatedDate: a.standardFields.updatedDate!,
    };
  }
}
