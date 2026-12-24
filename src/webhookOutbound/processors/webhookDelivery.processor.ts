import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger, NotFoundException, type OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { WebhookDelivery, WebhookDeliveryResultENUM, WebhookDirectionENUM } from '@kineticflux/shared-dto';
import { signWebhookBody } from '@kineticflux/shared-dto/network';
import { Repository } from 'typeorm';
import { DelayedError, Job, UnrecoverableError } from 'bullmq';
import { WebhookDeliveryJobData } from '../services/webhookOutboundDispatcher.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { SecretReservedException } from '../../secretRefs/secretRefNames.js';
import { isVaultValueMissing } from '../../secretRefs/services/vault.client.js';
import { redactSignatureHeader } from '../../shared/webhook.util.js';
import { DnsUnavailableError, fetchPinned, SsrfPolicyError, RedirectPolicyError } from '../../shared/network/fetchPinned.js';
import { WEBHOOK_DELIVERY_LIMITER_MAX, WEBHOOK_DELIVERY_LIMITER_DURATION_MS } from '../services/webhookOutboundRateLimit.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { WebhookCircuitBreakerService } from '../services/webhookCircuitBreaker.service.js';
import { isHostFailureStatus } from '../services/webhookCircuitBreaker.js';
import { BULL_WORKER_OPTIONS } from '../../shared/bullWorkerOptions.js';
import { workerCloseable } from '../../shared/bullmqShutdownGuard.js';
import { ShutdownCoordinator } from '../../shared/shutdownCoordinator.js';
import { cleanAndCut } from '../../shared/cleanAndCut.js';

const TIMEOUT_MS = 10_000;
const RESPONSE_BODY_CAP = 1024;

/** Its text is ours, so it may be read by everybody who can read the queue, the log, the events and the deliveries. */
class WebhookDeliveryError extends Error {}

/**
 * What an error is, without its text: that can quote the address of the webhook, whose path often is its token, or
 * the answer of the receiver, which repeats it in forms that no list of ours has all of. (svc-122-05, D134)
 */
function kindOf(err: unknown): string {
  const [codes, names]: [unknown[], string[]] = [[], []];
  for (let at = err; typeof at === 'object' && at !== null && names.length < 5; at = (at as Error).cause) {
    const { code, name } = at as Error & { code?: unknown };
    codes.push(code);
    names.push(name === 'Error' ? '' : name);
  }
  return [...codes, ...names].find((kind): kind is string => typeof kind === 'string' && /^[A-Za-z0-9][A-Za-z0-9_]{1,59}$/.test(kind)) ?? 'unknown error';
}

/**
 * RES-SVC-11: how many delivery jobs this worker runs at once.
 *
 * The processor previously carried only a `limiter`, so `concurrency` fell back
 * to BullMQ's default of 1 — strictly serial. One blackholed customer endpoint
 * therefore stalled EVERY tenant's deliveries behind its 10s timeout × 5
 * attempts, and the processor's own docblock named this as known and unfixed.
 * The global limiter (50/sec) still bounds total throughput, so raising
 * concurrency buys only the head-of-line fix, which is exactly what is wanted.
 */
const WEBHOOK_DELIVERY_CONCURRENCY = 8;

/**
 * RES-SVC-11: fraction of per-attempt failure warns actually logged.
 *
 * A dead endpoint on a busy org produces one warn per attempt per delivery, and
 * a fleet-wide receiver outage turns that into the loudest thing in the log at
 * exactly the moment the log matters. The ERROR row and the terminal
 * `@OnWorkerEvent('failed')` line are unsampled — those are the records of
 * record; only the repetitive per-attempt chatter is thinned.
 */
const ATTEMPT_WARN_SAMPLE_RATE = 0.1;

/**
 * BullMQ processor for the `webhooks-delivery` queue.
 *
 * Performs the actual outbound HTTP POST, records the delivery in the
 * `webhook_deliveries` table (direction='outbound'), and throws on failure.
 *
 * Retry classification:
 *  - TRANSIENT failures (network error, DNS or Vault that does not answer, non-2xx response)
 *    throw a plain `Error` so BullMQ retries with exponential backoff.
 *  - PERMANENT failures (SSRF-blocked URL, missing/empty signing secret)
 *    throw `UnrecoverableError` so the job moves straight to failed — retrying
 *    can't succeed (the URL/secret won't change) and would only spam the
 *    delivery log with duplicate ERROR rows and delay the final FAILED state.
 *  - DEFERRALS (RES-SVC-11r) are neither: when the per-host circuit breaker is
 *    open the job is moved back to the delayed set with its attempts INTACT and
 *    `DelayedError` is thrown. A host that is down must not eat this delivery's
 *    retry budget before it has had a chance to come back.
 *
 * Circuit breaker (RES-SVC-11r): `WebhookCircuitBreakerService` counts host-level
 * failures in Redis and, past a threshold, defers further deliveries to that host
 * for a cooldown. It is scoped per organization and HOST, so a dead receiver stops consuming the
 * 8 concurrency slots without touching any other host's deliveries, and it fails
 * OPEN in every direction — Redis down, no job token, `moveToDelayed` rejected,
 * or `WEBHOOK_CB_ENABLED=false` all fall straight through to a normal delivery.
 *
 * Security:
 *  - SSRF: every outbound URL is delivered via `fetchPinned`, which resolves DNS
 *    ONCE, rejects loopback / RFC-1918 / link-local / metadata IPs, and PINS the
 *    connection to the validated address (undici never re-resolves) — closing the
 *    resolve-then-fetch DNS-rebinding TOCTOU left by the old assert+fetch pair.
 *  - HMAC: when the flow carries a `webhookSecretRefId`, the body is signed
 *    (`X-KF-Signature: sha256=<hex>`). A configured-but-unresolvable secret
 *    fails closed (records ERROR, throws) rather than sending unsigned.
 *
 * Receiver verification recipe: read the EXACT raw request body (do not
 * re-serialize JSON — whitespace differences break the HMAC), then call the
 * Foundation helper `verifyWebhookSignature(rawBody, req.headers['x-kf-signature'], secret)`
 * (constant-time compare; fails closed on empty/missing). The signature is
 * `signWebhookBody(rawBody, secret)` = `'sha256=' + hmacSha256Hex(rawBody, secret)`.
 *
 * SVC-SEC-081: `limiter` bounds how fast THIS worker starts new delivery
 * jobs, globally across every org (default 50/sec — see
 * webhookOutboundRateLimit.ts). Before this, `@Processor('webhooks-delivery')`
 * carried no options at all — no limiter, no explicit `concurrency` (which
 * defaults to serial/1 processing), so nothing bounded queue-flood/worker-
 * saturation risk. This is a coarse global floor; it does NOT fix the
 * separately-noted head-of-line-blocking risk (one slow receiver's 10s
 * timeout still stalls whatever is queued behind it under the default
 * concurrency=1) — raising concurrency is a distinct, out-of-scope change.
 * Complements the per-org token bucket in WebhookOutboundDispatcherService,
 * which bounds per-org fan-in at enqueue time rather than total worker
 * throughput at process time.
 */
@Processor('webhooks-delivery', { ...BULL_WORKER_OPTIONS, concurrency: WEBHOOK_DELIVERY_CONCURRENCY, limiter: { max: WEBHOOK_DELIVERY_LIMITER_MAX, duration: WEBHOOK_DELIVERY_LIMITER_DURATION_MS } })
@Injectable()
export class WebhookDeliveryProcessor extends WorkerHost implements OnApplicationBootstrap {
  private readonly log = new Logger(WebhookDeliveryProcessor.name);

  constructor(
    @InjectRepository(WebhookDelivery)
    private readonly deliveryRepo: Repository<WebhookDelivery>,
    private readonly secretRefService: SecretRefService,
    private readonly events: KFEventEmitterV2,
    private readonly breaker: WebhookCircuitBreakerService,
    private readonly shutdownCoordinator: ShutdownCoordinator,
  ) {
    super();
  }

  // SHUTDOWN-DRAIN-HANG: see bullmqShutdownGuard.ts. Not onModuleInit —
  // `this.worker` does not exist until @nestjs/bullmq's own onModuleInit has run.
  onApplicationBootstrap(): void {
    this.shutdownCoordinator.register(workerCloseable(this.worker, 'webhooks-delivery'));
  }

  /**
   * `token` is BullMQ's per-attempt job lock token. NestJS binds this method
   * straight through as the worker's processor fn (`bull.explorer.ts` →
   * `new Worker(queueName, instance.process.bind(instance), …)`), and BullMQ
   * calls it as `processFn(job, token)` — so the second parameter is the real
   * token, not something this class has to fabricate. `moveToDelayed` needs it
   * to prove it still holds the lock before releasing the job.
   */
  async process(job: Job<WebhookDeliveryJobData>, token?: string): Promise<void> {
    try {
      await this.deliver(job, token);
    } catch (err) {
      if (err instanceof WebhookDeliveryError || err instanceof UnrecoverableError || err instanceof DelayedError) throw err;
      // BullMQ keeps text and stack of what is thrown here in Redis, as `failedReason` and `stacktrace`.
      throw new WebhookDeliveryError(`Webhook not sent (${kindOf(err)})`);
    }
  }

  private async deliver(job: Job<WebhookDeliveryJobData>, token?: string): Promise<void> {
    const { deliveryId, webhookUrl, webhookSecretRefId, body, flowId, organizationId, flowRunId } = job.data;
    const rawBody = JSON.stringify(body);

    // RES-SVC-11r: per-host breaker gate, ahead of ALL work — before the secret
    // resolve, before the wire. A host that is already known-down should cost
    // this worker one Redis EXISTS, not a Vault round-trip plus a 10s timeout.
    const host = this.breaker.targetOf(organizationId, webhookUrl);
    if (host !== null && (await this.breaker.isOpen(host)) && (await this.deferForCooldown(job, token, host))) {
      // BullMQ contract (pinned by webhookDelivery.breaker.int-spec.ts against
      // bullmq@5.80.5): after a successful in-processor `moveToDelayed` the
      // processor MUST throw `DelayedError`. `Worker.handleFailed` special-cases
      // it (`worker.js` — `err instanceof DelayedError || err.name == 'DelayedError'`)
      // and returns WITHOUT calling `job.moveToFailed`, which is the whole point:
      // the job is already in the delayed set, so any other outcome — returning
      // normally (→ moveToCompleted) or throwing anything else (→ moveToFailed) —
      // is a second terminal transition on a job that is no longer active. That
      // both records a bogus outcome and burns the attempt this path exists to
      // preserve.
      throw new DelayedError(`webhook circuit breaker open for host=${host}`);
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-KF-Delivery-Id': deliveryId,
      'X-KF-Event': 'run.terminal',
    };

    // HMAC signing — when a secret ref is configured, sign the body and fail
    // closed if the secret cannot be resolved (never deliver unsigned when a
    // signature was expected). Receivers verify with the same HMAC-SHA256 over
    // the exact raw body and a constant-time compare of the `sha256=<hex>` value.
    if (webhookSecretRefId) {
      let secret: string;
      try {
        secret = await this.secretRefService.resolve(organizationId, webhookSecretRefId);
      } catch (err) {
        // Never unsigned. Vault, the database or a locked vault can be back at the next
        // attempt (svc-121-02).
        if (!(err instanceof NotFoundException || err instanceof SecretReservedException || isVaultValueMissing(err))) throw new WebhookDeliveryError(`Webhook not sent: its signing secret cannot be read now (${kindOf(err)})`);
        // A secret that is not there is a permanent config error: not retryable, so we
        // don't burn 5 attempts on a misconfiguration.
        await this.recordError(organizationId, flowId, flowRunId, `signing secret unresolvable (${kindOf(err)})`);
        throw new UnrecoverableError(`Webhook signing secret ${webhookSecretRefId} unresolvable (${kindOf(err)})`);
      }
      if (!secret) {
        await this.recordError(organizationId, flowId, flowRunId, 'signing secret resolved empty');
        throw new UnrecoverableError(`Webhook signing secret ${webhookSecretRefId} resolved empty`);
      }
      headers['X-KF-Signature'] = signWebhookBody(rawBody, secret);
    }

    // W2: redact the outbound X-KF-Signature before storing.  The full HMAC
    // value is a secret — it lets anyone who reads the delivery log replay
    // webhook calls authenticated as us.  Store only the algorithm prefix
    // (e.g. "sha256=…") for operator diagnostics.
    const sigHeaderRaw = headers['X-KF-Signature'] ?? null;
    const sigHeaderStored = sigHeaderRaw ? this.redactSig(sigHeaderRaw) : null;

    // W2: capture startMs here (after signing guard) so latencyMs reflects the
    // true network round-trip rather than setup overhead.
    const startMs = Date.now();

    // Use AbortSignal.timeout instead of the manual AbortController+setTimeout
    // pattern — fewer moving parts and the signal is GC'd automatically on
    // timeout rather than needing an explicit clearTimeout.
    const signal = AbortSignal.timeout(TIMEOUT_MS);

    // SSRF + DNS-rebinding (svc-flows-runs-1 / THEME-DNS-REBIND): fetchPinned
    // resolves the hostname ONCE, validates every resolved IP against the
    // private/loopback/link-local/metadata blocklist, and pins the connection to
    // those validated addresses (undici never re-resolves). This closes the
    // resolve-then-fetch TOCTOU where a rebinding host passed the old
    // assertPublicUrlAsync guard and then connected to a private IP.
    //
    // SVC-SEC-080 (belt-and-suspenders for the central SVC-SEC-003 fix): pass
    // `redirect:'error'` so this delivery NEVER follows a redirect — even if the
    // shared fetchPinned follow-default is ever changed. `webhookUrl` is
    // org-admin-controlled, so an auto-followed `302 → 169.254.169.254` would be a
    // blind SSRF POST into internal net / cloud metadata. fetchPinned already
    // forces `redirect:'manual'` at the undici level and re-pins every hop; this
    // makes the "do not follow at all" intent explicit and independent.
    //
    // An SSRF block (or a redirect under `redirect:'error'`) is a PERMANENT failure
    // (the URL won't change between retries) so we throw UnrecoverableError to move
    // the job straight to failed instead of burning 5 backoff attempts. Transient
    // network / non-2xx failures still throw a plain Error and keep retrying.
    let outcome: { ok: boolean; status: number };
    try {
      outcome = await fetchPinned(
        webhookUrl,
        { method: 'POST', headers, body: rawBody, signal, redirect: 'error' },
        async (resp) => {
          // Read to its end, up to the cap (RES-SVC-11), so that the receiver is not cut off, and
          // dropped: who reads the deliveries cannot edit the flow, and an answer often repeats
          // the address. (svc-122-05, D134)
          await resp.text().catch(() => '');
          return { ok: resp.ok, status: resp.status };
        },
        { field: 'webhookUrl', maxResponseBytes: RESPONSE_BODY_CAP * 8 },
      );
    } catch (err) {
      if (err instanceof SsrfPolicyError && !(err instanceof DnsUnavailableError)) {
        this.log.warn(`webhook SSRF blocked flow=${flowId}`);
        await this.recordError(organizationId, flowId, flowRunId, 'SSRF blocked: the address is not allowed');
        throw new UnrecoverableError('Webhook URL blocked by SSRF policy');
      }
      if (err instanceof RedirectPolicyError) {
        // A webhook receiver that responds with a redirect is a permanent config
        // error (we deliver a signed POST to a fixed URL; a redirect means it is
        // not accepting the delivery directly). Fail closed + non-retryable rather
        // than following it (SSRF) or spamming 5 ERROR rows.
        this.log.warn(`webhook redirect blocked flow=${flowId}`);
        await this.recordError(organizationId, flowId, flowRunId, 'redirect blocked: the receiver answered with a redirect, which is not followed');
        throw new UnrecoverableError('Webhook URL returned a redirect (not followed)');
      }
      // Transient network failure (DNS unreachable, connection reset, timeout):
      // retryable — keep BullMQ's backoff alive. This is the strongest possible
      // host-health signal (nothing answered at all), so it always counts toward
      // the breaker; the two permanent classes above deliberately do not, being
      // per-flow config errors rather than anything about the host.
      if (host !== null) await this.breaker.recordFailure(host);
      const failure = new WebhookDeliveryError(err instanceof DnsUnavailableError ? 'The name of the receiver of the webhook could not be looked up' : `The receiver of the webhook did not answer (${kindOf(err)})`);
      this.sampledAttemptWarn(`webhook delivery failed deliveryId=${deliveryId}: ${failure.message}`);
      throw failure;
    }

    const latencyMs = Date.now() - startMs;

    // RES-SVC-11r: feed the breaker the host-health verdict for this attempt.
    // A 2xx CLOSES the breaker outright (clears the window's failures) — the
    // receiver demonstrably works, so nothing from an earlier outage should
    // carry forward. `isHostFailureStatus` deliberately counts only 5xx/429/408,
    // not every non-2xx: see its docblock for why a 4xx must not let one org's
    // bad payload defer every other org's deliveries to a shared host.
    if (host !== null) {
      if (outcome.ok) await this.breaker.recordSuccess(host);
      else if (isHostFailureStatus(outcome.status)) await this.breaker.recordFailure(host);
    }

    await this.deliveryRepo
      .save(
        this.deliveryRepo.create({
          organizationId,
          triggerId: null,
          flowId,
          flowRunId,
          result: outcome.ok ? WebhookDeliveryResultENUM.ACCEPTED : WebhookDeliveryResultENUM.ERROR,
          status: outcome.status,
          latencyMs,
          sourceIp: null,
          userAgent: null,
          bodyHash: null,
          sigHeader: sigHeaderStored,
          errorMessage: outcome.ok ? null : `The receiver answered with status ${outcome.status}`,
          direction: WebhookDirectionENUM.OUTBOUND,
        }),
        // The receiver has the webhook: only its answer decides whether it is sent again (svc-121-04).
      )
      .catch((err: unknown) => this.log.error(`failed to record webhook delivery deliveryId=${deliveryId}: ${err instanceof Error ? err.message : String(err)}`));

    if (!outcome.ok) {
      const err = new WebhookDeliveryError(`Webhook returned ${outcome.status}`);
      this.sampledAttemptWarn(`webhook delivery failed deliveryId=${deliveryId}: ${err.message}`);
      throw err; // BullMQ will retry
    }
  }

  /**
   * Moves the job back to the delayed set for a cooldown WITHOUT consuming one
   * of its 5 attempts. Returns whether the move actually happened.
   *
   * The attempt is preserved by BullMQ itself: `Job.moveToDelayed` passes
   * `skipAttempt: true` unconditionally (`job.js`), and the `moveToDelayed` Lua
   * only does `HINCRBY <jobKey> atm 1` when that flag is `"0"`
   * (`scripts/moveToDelayed-12.js`). So `attemptsMade` is untouched and the job
   * still has its full retry budget for when the receiver comes back — which is
   * the entire reason the breaker defers instead of just failing fast.
   *
   * Returns FALSE (and the caller delivers normally) when the job cannot be
   * safely parked:
   *  - no `token` — without the lock token the Lua's `removeLock` cannot verify
   *    ownership;
   *  - `moveToDelayed` rejected — e.g. the lock was lost to a stall, or the job
   *    is no longer in the active list.
   *
   * Both are fail-open on purpose, consistent with the rest of the breaker: an
   * un-parkable job is delivered rather than abandoned. Throwing `DelayedError`
   * after a FAILED move would be the genuinely damaging outcome — the worker
   * would skip `moveToFailed`, and a job that is neither active nor delayed nor
   * finished just sits there until the stalled-job checker rescues it.
   */
  private async deferForCooldown(job: Job<WebhookDeliveryJobData>, token: string | undefined, host: string): Promise<boolean> {
    if (token === undefined) {
      this.log.warn(`webhook circuit breaker open for host=${host} but no job token available — delivering normally`);
      return false;
    }
    const delayMs = this.breaker.cooldownDelayMs();
    try {
      await job.moveToDelayed(Date.now() + delayMs, token);
      return true;
    } catch (err) {
      this.log.warn(`webhook circuit breaker could not defer job ${job.id ?? '?'} for host=${host} — delivering normally: ${(err as Error).message}`);
      return false;
    }
  }

  /**
   * RES-SVC-11: thin the repetitive per-attempt warns. The ERROR row and the
   * terminal failure line are never sampled — those are the records of record.
   */
  private sampledAttemptWarn(message: string): void {
    if (Math.random() < ATTEMPT_WARN_SAMPLE_RATE) this.log.warn(message);
  }

  /**
   * RES-SVC-11: the final-attempt hook the delivery log was missing.
   *
   * The transient path throws so BullMQ retries, and writes NO
   * `webhook_deliveries` row — so the customer-visible delivery log was blind to
   * the most common failure there is, and when the last attempt gave up nothing
   * recorded that either. The job simply vanished into `removeOnFail`. This
   * fires only once the job is genuinely exhausted, writes the ERROR row, and
   * emits a terminal event so a notification surface has something to hang off.
   */
  @OnWorkerEvent('failed')
  onFailed(job: Job<WebhookDeliveryJobData> | undefined, err: Error): void {
    if (!job) return;
    // RES-SVC-11r: a breaker deferral is NOT a failure — the job was parked in
    // the delayed set with its attempts intact and will be tried again.
    // `Worker.handleFailed` short-circuits on DelayedError before it emits
    // 'failed', so this should be unreachable; it is here because the cost of
    // being wrong is a bogus ERROR row plus a `permanentlyFailed` event for a
    // delivery that is still very much alive. Name-checked as well as
    // instanceof-checked, exactly as BullMQ does it, so a duplicate bullmq copy
    // in the module graph cannot defeat the check.
    if (err instanceof DelayedError || err.name === 'DelayedError') return;
    // `UnrecoverableError` paths already wrote their own ERROR row before
    // throwing; they arrive here with attemptsMade below the cap.
    const maxAttempts = job.opts?.attempts ?? 1;
    const exhausted = err instanceof UnrecoverableError || job.attemptsMade >= maxAttempts;
    if (!exhausted) return;

    const { organizationId, flowId, flowRunId } = job.data;
    // From `process`, or from BullMQ itself (a job that stalled).
    const reason = cleanAndCut(err.message, RESPONSE_BODY_CAP);
    this.log.error(`webhook delivery permanently failed flow=${flowId} run=${flowRunId} attempts=${job.attemptsMade}: ${reason}`);
    // Fire-and-forget: this is an event-handler callback, so neither the row
    // write nor the emit may throw out of it.
    void (async () => {
      if (!(err instanceof UnrecoverableError)) {
        await this.recordError(organizationId, flowId, flowRunId, `delivery abandoned after ${job.attemptsMade.toString()} attempts: ${reason}`);
      }
      this.events.emit('webhook.outbound.permanently_failed', {
        organizationId,
        flowId,
        flowRunId,
        attempts: job.attemptsMade,
        reason,
      });
    })().catch((e: unknown) => {
      this.log.error(`failed to finalize permanently-failed webhook delivery: ${e instanceof Error ? e.message : String(e)}`);
    });
  }

  /**
   * Redacts a webhook signature header value for storage.
   * Delegates to the shared `redactSignatureHeader` helper (keeps the algorithm
   * prefix e.g. "sha256=" and replaces the rest with "…").
   */
  private redactSig(value: string): string {
    return redactSignatureHeader(value);
  }

  /**
   * Records a failed outbound delivery (direction='outbound', result=ERROR)
   * before the processor throws. Used for the fail-closed paths (signing-secret
   * unresolvable, SSRF blocked) so the failure is observable in webhook_deliveries
   * rather than only in worker logs.
   */
  private async recordError(organizationId: string, flowId: string, flowRunId: string, message: string): Promise<void> {
    await this.deliveryRepo
      .save(
        this.deliveryRepo.create({
          organizationId,
          triggerId: null,
          flowId,
          flowRunId,
          result: WebhookDeliveryResultENUM.ERROR,
          // 0 = never reached the wire (signing/SSRF rejected before fetch); the
          // `status` column is NOT NULL, so 0 is the sentinel for "no HTTP response".
          status: 0,
          latencyMs: null,
          sourceIp: null,
          userAgent: null,
          bodyHash: null,
          sigHeader: null,
          errorMessage: cleanAndCut(message, RESPONSE_BODY_CAP),
          direction: WebhookDirectionENUM.OUTBOUND,
        }),
      )
      .catch((e) => this.log.error(`failed to record webhook delivery error: ${(e as Error).message}`));
  }
}
