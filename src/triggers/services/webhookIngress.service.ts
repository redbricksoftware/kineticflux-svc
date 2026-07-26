import { BadRequestException, HttpException, Injectable, InternalServerErrorException, Logger, PayloadTooLargeException, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DEFAULT_WEBHOOK_TRIGGER_CONFIG, Flow, FlowVersion, RunStatusENUM, RunTriggerENUM, SecretRef, SignatureStrategyENUM, Trigger, WebhookDelivery, WebhookDeliveryResultENUM, type WebhookTriggerConfig } from '@kineticflux/shared-dto';
import { createHash } from 'node:crypto';
import { MoreThan, Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { redactSignatureHeader } from '../../shared/webhook.util.js';
import { VaultClient } from '../../secretRefs/services/vault.client.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';
import { TriggerSignatureService } from './triggerSignature.service.js';
import { WebhookDeliveryService } from './webhookDelivery.service.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';

export interface WebhookIngressArgs {
  flowId: string;
  triggerId: string;
  rawBody: Buffer;
  headers: Record<string, string>;
  query: Record<string, string>;
  sourceIp: string | null;
  userAgent: string | null;
}

export interface WebhookIngressResult {
  flowRunId: string;
  organizationId: string;
  flowId: string;
  triggerId: string;
  status: RunStatusENUM;
  enqueuedAt: string; // ISO-8601
  links: {
    self: string;
    status: string;
  };
}

/**
 * How long to retain body-hash dedup state. Within this window a second
 * delivery with the same bodyHash from the same trigger is suppressed and
 * the prior run id is returned — preventing duplicate flow runs when the
 * sender retries on timeout. Defaults to 5 minutes; override via env.
 *
 * Number(env)-fail-open sweep: a malformed value used to silently resolve to
 * NaN, which would make every dedup-window comparison degrade unpredictably.
 * Refuse to boot on a bad operator-set value instead.
 */
const DEDUP_WINDOW_MS = requirePosIntEnv('WEBHOOK_DEDUP_WINDOW_MS', process.env.WEBHOOK_DEDUP_WINDOW_MS, 5 * 60 * 1000);

/**
 * Orchestrates the inbound webhook path:
 *
 *   1. Resolve trigger row; verify signature BEFORE checking enabled/flow state.
 *   2. Enforce body-size cap (defense-in-depth on top of the framework limit).
 *   3. Resolve signing secret from Vault.
 *   4. Verify signature (and replay window) via TriggerSignatureService.
 *   5. Check enabled flag and flow-deleted state (AFTER signature verify so
 *      callers cannot distinguish those states from a bad signature — uniform 401).
 *   6. Parse JSON body.
 *   7. Enqueue a FlowRun via RunsEnqueueService with seedInputs.
 *   8. Update lastTriggeredAt; write WebhookDelivery ACCEPTED row.
 *
 * Every reject path writes its own WebhookDelivery row (NOT_FOUND,
 * SIGNATURE_INVALID, REPLAY_WINDOW_EXPIRED, PAYLOAD_TOO_LARGE,
 * TRIGGER_DISABLED, BAD_REQUEST, ERROR) and re-throws an `HttpException` so
 * the controller maps to the correct status code.
 *
 * Logging: redactSecrets-style discipline — the signature header is
 * truncated to its prefix; the secret never logs.
 */
@Injectable()
export class WebhookIngressService {
  private readonly logger = new Logger(WebhookIngressService.name);

  constructor(
    @InjectRepository(Trigger, 'read') private readonly triggersRead: Repository<Trigger>,
    @InjectRepository(Trigger) private readonly triggers: Repository<Trigger>,
    @InjectRepository(SecretRef, 'read') private readonly secretRefsRead: Repository<SecretRef>,
    @InjectRepository(Flow, 'read') private readonly flowsRead: Repository<Flow>,
    @InjectRepository(FlowVersion, 'read') private readonly flowVersionsRead: Repository<FlowVersion>,
    private readonly vault: VaultClient,
    private readonly secretRefService: SecretRefService,
    private readonly enqueue: RunsEnqueueService,
    private readonly signatures: TriggerSignatureService,
    private readonly delivery: WebhookDeliveryService,
    private readonly events: KFEventEmitterV2,
    @InjectRepository(WebhookDelivery, 'read') private readonly webhookDeliveriesRead: Repository<WebhookDelivery>,
  ) {}

  async ingress(args: WebhookIngressArgs): Promise<WebhookIngressResult> {
    const startedAt = Date.now();
    const bodyHash = createHash('sha256').update(args.rawBody).digest('hex');
    // W10: sigHeaderRaw is read AFTER the trigger config is assembled so the
    // correct signatureHeader key is used (it varies by trigger config, not
    // by the global default).  For the early rejection paths that fire before
    // cfg is assembled, sigHeaderRaw is undefined (we don't know the header
    // name yet).  After cfg is assembled the correct value is resolved below.
    let sigHeaderRaw: string | undefined = void 0;

    const trigger = await this.triggersRead.findOne({
      where: { triggerId: args.triggerId, flowId: args.flowId },
    });
    if (!trigger) {
      await this.recordReject({
        organizationId: null,
        triggerId: null,
        flowId: args.flowId,
        result: WebhookDeliveryResultENUM.NOT_FOUND,
        // SECURITY (audit I4): delivery-log status stays 404 so operators can
        // grep for NOT_FOUND rows and distinguish them from SIGNATURE_INVALID.
        // Only the HTTP response is uniform 401 (see throw below).
        status: 404,
        startedAt,
        sigHeaderRaw,
        bodyHash,
        sourceIp: args.sourceIp,
        userAgent: args.userAgent,
        errorMessage: 'No trigger row matches the URL parameters.',
      });
      // SECURITY (audit I4): return 401 (not 404) so callers cannot enumerate
      // valid (flowId, triggerId) pairs. The delivery log still records
      // NOT_FOUND so operators can debug missing triggers.
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    if (trigger.flowId !== args.flowId) {
      // IDOR defense — never reachable through the SQL where-clause above,
      // but kept as belt-and-braces against future query refactors.
      await this.recordReject({
        organizationId: trigger.organizationId,
        triggerId: trigger.triggerId,
        flowId: args.flowId,
        result: WebhookDeliveryResultENUM.NOT_FOUND,
        // SECURITY (audit I4): delivery-log status stays 404 so operators can
        // distinguish this case from SIGNATURE_INVALID in the audit log.
        status: 404,
        startedAt,
        sigHeaderRaw,
        bodyHash,
        sourceIp: args.sourceIp,
        userAgent: args.userAgent,
        errorMessage: 'Trigger.flowId does not match URL flowId.',
      });
      // SECURITY (audit I4): return 401 (not 404) — uniform response prevents
      // callers from enumerating valid trigger IDs via IDOR probing.
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // Soft-deleted flow: 410 Gone. Per the org-filter guard anti-pattern, always
    // include organizationId in the where clause on tenant-scoped tables. N3:
    // deletedDate is a @DeleteDateColumn, so find() auto-excludes deleted rows —
    // withDeleted() is required here precisely BECAUSE we need to see the deleted
    // flow to return 410 (rather than a generic not-found).
    const flowRow = await this.flowsRead.findOne({
      where: { flowId: trigger.flowId, organizationId: trigger.organizationId },
      select: { flowId: true, standardFields: { deletedDate: true }, publishedVersionId: true },
      withDeleted: true,
    });
    if (flowRow?.standardFields?.deletedDate) {
      await this.recordReject({
        organizationId: trigger.organizationId,
        triggerId: trigger.triggerId,
        flowId: trigger.flowId,
        result: WebhookDeliveryResultENUM.FLOW_DELETED,
        status: 410,
        startedAt,
        sigHeaderRaw,
        bodyHash,
        sourceIp: args.sourceIp,
        userAgent: args.userAgent,
        errorMessage: 'Flow has been deleted.',
      });
      // SECURITY (audit W10): uniform 401 — callers must not be able to
      // distinguish a deleted flow from a bad signature or non-existent trigger.
      // The delivery log above records status=410/FLOW_DELETED for operators.
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // Publish gate (bug #19): a Trigger row is allocated as soon as the user
    // drops a trigger node onto the canvas, but Publish is the user's intent
    // gate. Reject any ingress whose owning flow has no publishedVersionId, OR
    // whose trigger vertex is not present in the published version's graph.
    // Done BEFORE signature verification so unpublished triggers don't consume
    // crypto / Vault cycles and don't leak via timing in the verify path.
    // Response is uniform 401 (matches NOT_FOUND, audit I4) so external callers
    // cannot distinguish draft-only triggers from non-existent ones.
    const publishedVersionId = flowRow?.publishedVersionId ?? null;
    let publishedVersionVertexFound = false;
    if (publishedVersionId) {
      const publishedVersion = await this.flowVersionsRead.findOne({
        where: { flowVersionId: publishedVersionId, organizationId: trigger.organizationId },
        select: { flowVersionId: true, data: true },
      });
      const nodes = publishedVersion?.data?.nodes ?? [];
      publishedVersionVertexFound = nodes.some((n) => n.id === trigger.vertexId);
    }
    if (!publishedVersionVertexFound) {
      await this.recordReject({
        organizationId: trigger.organizationId,
        triggerId: trigger.triggerId,
        flowId: trigger.flowId,
        result: WebhookDeliveryResultENUM.TRIGGER_UNPUBLISHED,
        // Delivery-log status 404 so operators can grep TRIGGER_UNPUBLISHED rows
        // alongside NOT_FOUND ones; the HTTP response remains uniform 401.
        status: 404,
        startedAt,
        sigHeaderRaw,
        bodyHash,
        sourceIp: args.sourceIp,
        userAgent: args.userAgent,
        errorMessage: publishedVersionId ? 'Trigger vertex is not in the published flow version.' : 'Flow has no published version.',
      });
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    const cfg: WebhookTriggerConfig = {
      ...DEFAULT_WEBHOOK_TRIGGER_CONFIG,
      ...(trigger.config as unknown as Partial<WebhookTriggerConfig>),
    };

    // W10: read sigHeaderRaw AFTER cfg is assembled so the correct
    // signatureHeader key is used (e.g. 'X-Adp-Signature' vs 'X-Kf-Signature').
    // The header name is trigger-config-specific, not a global constant.
    sigHeaderRaw = args.headers[cfg.signatureHeader.toLowerCase()];

    if (args.rawBody.length > cfg.maxBodyBytes) {
      await this.recordReject({
        organizationId: trigger.organizationId,
        triggerId: trigger.triggerId,
        flowId: trigger.flowId,
        result: WebhookDeliveryResultENUM.PAYLOAD_TOO_LARGE,
        status: 413,
        startedAt,
        sigHeaderRaw,
        bodyHash,
        sourceIp: args.sourceIp,
        userAgent: args.userAgent,
        errorMessage: `Body ${args.rawBody.length}B exceeds cap ${cfg.maxBodyBytes}B.`,
      });
      throw new PayloadTooLargeException({ error: 'payload_too_large' });
    }

    if (cfg.signatureStrategy === SignatureStrategyENUM.NONE) {
      // svc-36-F2: NoneStrategy.verify() is never reached on this path (the
      // verify block below is bypassed for NONE).  Emit the WARN directly here
      // so unsigned acceptance is always visible in the audit trail.  The
      // WebhookDelivery ACCEPTED row is the primary signal, but this WARN gives
      // a searchable per-request log entry for operators who rely on it.
      this.logger.warn('Accepting webhook without signature verification (NO_SIGNATURE_STRATEGY)', {
        triggerId: trigger.triggerId,
        org_id: trigger.organizationId,
      });
    } else {
      let secret = '';
      if (trigger.signingSecretRefId) {
        const ref = await this.secretRefsRead.findOne({
          where: { secretRefId: trigger.signingSecretRefId, organizationId: trigger.organizationId },
        });
        if (ref) {
          try {
            // Phase-aware resolve: handles Phase 1 (plaintext) and Phase 2
            // (Transit-wrapped DEK + AES-GCM) so Phase-2 orgs' signing secrets
            // are not returned as raw ciphertext (XC-secrets-F1).
            secret = await this.secretRefService.resolve(trigger.organizationId, ref.secretRefId, 'webhook-ingress');
          } catch (err) {
            this.logger.error(`Failed to resolve trigger secret: ${(err as Error).message}`);
            await this.recordReject({
              organizationId: trigger.organizationId,
              triggerId: trigger.triggerId,
              flowId: trigger.flowId,
              result: WebhookDeliveryResultENUM.ERROR,
              status: 500,
              startedAt,
              sigHeaderRaw,
              bodyHash,
              sourceIp: args.sourceIp,
              userAgent: args.userAgent,
              errorMessage: 'Failed to resolve trigger signing secret.',
            });
            throw new InternalServerErrorException({ error: 'internal_error' });
          }
        }
      }

      // A non-NONE strategy with no usable secret (no signingSecretRefId, a
      // missing/soft-deleted ref, or a ref that resolved to an empty string)
      // MUST hard-fail. Proceeding would call verify() with secret='' — the
      // Foundation verifier fails closed on that, but we must not even reach
      // it: an empty-secret "verification" is a misconfiguration, not a
      // signature mismatch, and should be recorded as ERROR + rejected 401.
      if (!secret) {
        await this.recordReject({
          organizationId: trigger.organizationId,
          triggerId: trigger.triggerId,
          flowId: trigger.flowId,
          result: WebhookDeliveryResultENUM.ERROR,
          status: 401,
          startedAt,
          sigHeaderRaw,
          bodyHash,
          sourceIp: args.sourceIp,
          userAgent: args.userAgent,
          errorMessage: 'Signature strategy requires a signing secret, but none could be resolved.',
        });
        throw new UnauthorizedException({ error: 'unauthorized' });
      }

      const verifyResult = this.signatures.verify(cfg.signatureStrategy, {
        secret,
        rawBody: args.rawBody,
        headers: args.headers,
        timestampHeader: cfg.timestampHeader,
        replayWindowSeconds: cfg.replayWindowSeconds,
        signatureHeader: cfg.signatureHeader,
      });
      if (!verifyResult.ok) {
        const result = verifyResult.reason === 'REPLAY_WINDOW_EXPIRED' ? WebhookDeliveryResultENUM.REPLAY_WINDOW_EXPIRED : WebhookDeliveryResultENUM.SIGNATURE_INVALID;
        await this.recordReject({
          organizationId: trigger.organizationId,
          triggerId: trigger.triggerId,
          flowId: trigger.flowId,
          result,
          status: 401,
          startedAt,
          sigHeaderRaw,
          bodyHash,
          sourceIp: args.sourceIp,
          userAgent: args.userAgent,
          errorMessage: verifyResult.reason === 'REPLAY_WINDOW_EXPIRED' ? 'Timestamp outside replay window.' : 'Signature did not verify.',
        });
        // Generic 401 body — never leak which sub-case failed.
        throw new UnauthorizedException({ error: 'unauthorized' });
      }
    } // end else (non-NONE strategy)

    // W10: check trigger.enabled AFTER signature verification so the
    // TRIGGER_DISABLED state cannot be enumerated by probing disabled
    // triggers with arbitrary payloads (they would return 410 before
    // signature auth, leaking the enabled/disabled state to unauthenticated
    // callers).  The HTTP response is a uniform 401 — same as NOT_FOUND and
    // SIGNATURE_INVALID — so external callers cannot distinguish these cases.
    // The delivery log still records TRIGGER_DISABLED for operator visibility.
    if (!trigger.enabled) {
      await this.recordReject({
        organizationId: trigger.organizationId,
        triggerId: trigger.triggerId,
        flowId: trigger.flowId,
        result: WebhookDeliveryResultENUM.TRIGGER_DISABLED,
        // SECURITY: delivery-log status 410 for operator grep-ability;
        // HTTP response is uniform 401 (see throw below).
        status: 410,
        startedAt,
        sigHeaderRaw,
        bodyHash,
        sourceIp: args.sourceIp,
        userAgent: args.userAgent,
        errorMessage: 'Trigger is disabled.',
      });
      // Uniform 401 — prevents callers from enumerating disabled triggers.
      throw new UnauthorizedException({ error: 'unauthorized' });
    }

    // Parse JSON.
    let body: unknown;
    if (args.rawBody.length === 0) {
      await this.recordReject({
        organizationId: trigger.organizationId,
        triggerId: trigger.triggerId,
        flowId: trigger.flowId,
        result: WebhookDeliveryResultENUM.BAD_REQUEST,
        status: 400,
        startedAt,
        sigHeaderRaw,
        bodyHash,
        sourceIp: args.sourceIp,
        userAgent: args.userAgent,
        errorMessage: 'Empty body.',
      });
      throw new BadRequestException({ error: 'invalid_body' });
    }
    try {
      body = JSON.parse(args.rawBody.toString('utf8'));
    } catch {
      await this.recordReject({
        organizationId: trigger.organizationId,
        triggerId: trigger.triggerId,
        flowId: trigger.flowId,
        result: WebhookDeliveryResultENUM.BAD_REQUEST,
        status: 400,
        startedAt,
        sigHeaderRaw,
        bodyHash,
        sourceIp: args.sourceIp,
        userAgent: args.userAgent,
        errorMessage: 'Body is not valid JSON.',
      });
      throw new BadRequestException({ error: 'invalid_body' });
    }
    if (body === null) {
      await this.recordReject({
        organizationId: trigger.organizationId,
        triggerId: trigger.triggerId,
        flowId: trigger.flowId,
        result: WebhookDeliveryResultENUM.BAD_REQUEST,
        status: 400,
        startedAt,
        sigHeaderRaw,
        bodyHash,
        sourceIp: args.sourceIp,
        userAgent: args.userAgent,
        errorMessage: 'Body is JSON null.',
      });
      throw new BadRequestException({ error: 'invalid_body' });
    }
    // W16: reject non-object top-level values (arrays, primitives). The flow
    // graph expects a JSON object at the trigger vertex's inputs.body field.
    // Arrays and scalars are rejected here so connectors don't need to
    // defensively handle non-object bodies. This also prevents a DoS vector
    // where a deeply-nested array triggers O(n) spread in downstream handling.
    if (typeof body !== 'object' || Array.isArray(body)) {
      await this.recordReject({
        organizationId: trigger.organizationId,
        triggerId: trigger.triggerId,
        flowId: trigger.flowId,
        result: WebhookDeliveryResultENUM.BAD_REQUEST,
        status: 400,
        startedAt,
        sigHeaderRaw,
        bodyHash,
        sourceIp: args.sourceIp,
        userAgent: args.userAgent,
        errorMessage: 'Body must be a JSON object.',
      });
      throw new BadRequestException({ error: 'invalid_body' });
    }

    // Body-hash idempotency window (HIGH-3): check for a recent ACCEPTED
    // delivery with the same (triggerId, bodyHash) before enqueueing.  Webhook
    // senders routinely retry on timeout — without dedup, a retry after a 202
    // response (where the enqueue succeeded but the response was lost) would
    // duplicate the flow run.  The dedup is scoped to triggerId so hash
    // collisions across different triggers can never suppress legitimate runs.
    //
    // svc-36-F1: A DB-level unique index on (triggerId, bodyHash) WHERE result=ACCEPTED
    // (migration 1780235885000) backs this check.  Sequential retries now hit the
    // unique constraint at INSERT time; the pre-check covers the common sequential
    // case and avoids an unnecessary enqueue + 23505 conflict when a prior delivery
    // is visible on the read replica.  True concurrent simultaneous deliveries (two
    // requests arriving within the same millisecond) are still races — the unique
    // index guarantees only ONE will commit the ACCEPTED row; the second will get a
    // 23505 from the DB but since WebhookDeliveryService.record() swallows errors
    // the second run is already enqueued.  Full fix requires pre-enqueue advisory
    // lock; deferred as a follow-up (the sequential-retry case is the dominant
    // production scenario and is now correctly race-safe).
    const dedupThreshold = new Date(Date.now() - DEDUP_WINDOW_MS);
    const priorDelivery = await this.webhookDeliveriesRead.findOne({
      where: {
        triggerId: trigger.triggerId,
        bodyHash,
        result: WebhookDeliveryResultENUM.ACCEPTED,
        receivedAt: MoreThan(dedupThreshold),
      },
      select: { webhookDeliveryId: true, flowRunId: true, receivedAt: true },
      order: { receivedAt: 'DESC' },
    });
    if (priorDelivery?.flowRunId) {
      this.logger.debug(`Webhook dedup: suppressed duplicate delivery for trigger=${trigger.triggerId} bodyHash=${bodyHash.slice(0, 12)}… — returning prior run ${priorDelivery.flowRunId}`, {
        triggerId: trigger.triggerId,
        org_id: trigger.organizationId,
        priorFlowRunId: priorDelivery.flowRunId,
      });
      const links = {
        self: `/webhooks/${trigger.flowId}/${trigger.triggerId}/runs/${priorDelivery.flowRunId}`,
        status: `/webhooks/${trigger.flowId}/${trigger.triggerId}/runs/${priorDelivery.flowRunId}`,
      };
      return {
        flowRunId: priorDelivery.flowRunId,
        organizationId: trigger.organizationId,
        flowId: trigger.flowId,
        triggerId: trigger.triggerId,
        status: RunStatusENUM.QUEUED,
        enqueuedAt: priorDelivery.receivedAt.toISOString(),
        links,
      };
    }

    // runner-43-F1: Strip auth-bearing headers from the seed before persisting
    // or enqueuing. In API_KEY auth mode the trigger secret IS the x-api-key
    // header value, so forwarding args.headers verbatim embeds the secret in
    // flow_runs.inputs, re-publishes it to every downstream vertex via the
    // trigger's `headers` output, and makes it visible to any org user with
    // run-view permission.
    //
    // Denylist rationale: an allowlist would break existing flows that rely on
    // vendor delivery headers (Stripe-Signature, X-Hub-Signature-256, etc.)
    // that we cannot enumerate without breaking third-party webhooks. The
    // denylist precisely targets KF-owned auth headers plus standard HTTP auth.
    //
    // Additionally strip the trigger-specific signature/timestamp headers (from
    // cfg) in case the trigger is configured with a non-default header name
    // (e.g. 'X-Adp-Signature'). These are lowercased for comparison because
    // the controller normalises all incoming header keys to lowercase before
    // calling ingress().
    const AUTH_HEADER_DENYLIST = new Set(['x-api-key', 'authorization', 'x-kf-signature', 'x-kf-timestamp', cfg.signatureHeader.toLowerCase(), cfg.timestampHeader ? cfg.timestampHeader.toLowerCase() : null].filter((h): h is string => h !== null));

    const safeHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(args.headers)) {
      if (!AUTH_HEADER_DENYLIST.has(k.toLowerCase())) {
        safeHeaders[k] = v;
      }
    }

    // Enqueue.
    let runId!: string;
    let enqueuedRun!: { status: RunStatusENUM; enqueuedAt: Date; flowRunId: string };
    try {
      const run = await this.enqueue.enqueue({
        organizationId: trigger.organizationId,
        flowId: trigger.flowId,
        triggeredBy: RunTriggerENUM.WEBHOOK,
        triggerId: trigger.triggerId,
        triggerVertexId: trigger.vertexId,
        inputs: {
          [trigger.vertexId]: {
            body,
            headers: safeHeaders,
            query: args.query,
          },
        },
      });
      runId = run.flowRunId;
      enqueuedRun = run;
    } catch (err) {
      const status = err instanceof HttpException ? err.getStatus() : 500;
      await this.recordReject({
        organizationId: trigger.organizationId,
        triggerId: trigger.triggerId,
        flowId: trigger.flowId,
        result: WebhookDeliveryResultENUM.ERROR,
        status,
        startedAt,
        sigHeaderRaw,
        bodyHash,
        sourceIp: args.sourceIp,
        userAgent: args.userAgent,
        errorMessage: `Enqueue failed: ${(err as Error).message}`,
      });
      throw err;
    }

    await this.triggers.update({ triggerId: trigger.triggerId }, { lastTriggeredAt: new Date() });

    await this.delivery.record({
      organizationId: trigger.organizationId,
      triggerId: trigger.triggerId,
      flowId: trigger.flowId,
      flowRunId: runId,
      result: WebhookDeliveryResultENUM.ACCEPTED,
      status: 202,
      latencyMs: Date.now() - startedAt,
      sourceIp: args.sourceIp,
      userAgent: args.userAgent,
      bodyHash,
      sigHeader: this.redactSig(sigHeaderRaw),
    });

    await this.events.sendMessage('webhook.accepted', {
      triggerId: trigger.triggerId,
      flowId: trigger.flowId,
      organizationId: trigger.organizationId,
      flowRunId: runId,
    });

    const links = {
      self: `/webhooks/${trigger.flowId}/${trigger.triggerId}/runs/${runId}`,
      status: `/webhooks/${trigger.flowId}/${trigger.triggerId}/runs/${runId}`,
    };
    return {
      flowRunId: runId,
      organizationId: trigger.organizationId,
      flowId: trigger.flowId,
      triggerId: trigger.triggerId,
      status: enqueuedRun.status,
      enqueuedAt: enqueuedRun.enqueuedAt.toISOString(),
      links,
    };
  }

  private async recordReject(args: {
    organizationId: string | null;
    triggerId: string | null;
    flowId: string | null;
    result: WebhookDeliveryResultENUM;
    status: number;
    startedAt: number;
    sigHeaderRaw: string | undefined;
    bodyHash: string;
    sourceIp: string | null;
    userAgent: string | null;
    errorMessage?: string | null;
  }): Promise<void> {
    await this.delivery.record({
      organizationId: args.organizationId,
      triggerId: args.triggerId,
      flowId: args.flowId,
      flowRunId: null,
      result: args.result,
      status: args.status,
      latencyMs: Date.now() - args.startedAt,
      sourceIp: args.sourceIp,
      userAgent: args.userAgent,
      bodyHash: args.bodyHash,
      sigHeader: this.redactSig(args.sigHeaderRaw),
      errorMessage: args.errorMessage ?? null,
    });
    await this.events.sendMessage('webhook.rejected', {
      triggerId: args.triggerId,
      flowId: args.flowId,
      organizationId: args.organizationId,
      result: args.result,
    });
  }

  private redactSig(value: string | undefined): string | null {
    if (!value) return null;
    return redactSignatureHeader(value);
  }
}
