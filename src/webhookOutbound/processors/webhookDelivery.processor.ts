import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { WebhookDelivery, WebhookDeliveryResultENUM, WebhookDirectionENUM } from '@kineticflux/shared-dto';
import { signWebhookBody } from '@kineticflux/shared-dto/network';
import { Repository } from 'typeorm';
import { Job, UnrecoverableError } from 'bullmq';
import { WebhookDeliveryJobData } from '../services/webhookOutboundDispatcher.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { redactSignatureHeader } from '../../shared/webhook.util.js';
import { fetchPinned, SsrfPolicyError, RedirectPolicyError } from '../../shared/network/fetchPinned.js';
import { WEBHOOK_DELIVERY_LIMITER_MAX, WEBHOOK_DELIVERY_LIMITER_DURATION_MS } from '../services/webhookOutboundRateLimit.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';

const TIMEOUT_MS = 10_000;
const RESPONSE_BODY_CAP = 1024;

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
 *  - TRANSIENT failures (network error, non-2xx response) throw a plain `Error`
 *    so BullMQ retries with exponential backoff.
 *  - PERMANENT failures (SSRF-blocked URL, unresolvable/empty signing secret)
 *    throw `UnrecoverableError` so the job moves straight to failed — retrying
 *    can't succeed (the URL/secret won't change) and would only spam the
 *    delivery log with duplicate ERROR rows and delay the final FAILED state.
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
@Processor('webhooks-delivery', { concurrency: WEBHOOK_DELIVERY_CONCURRENCY, limiter: { max: WEBHOOK_DELIVERY_LIMITER_MAX, duration: WEBHOOK_DELIVERY_LIMITER_DURATION_MS } })
@Injectable()
export class WebhookDeliveryProcessor extends WorkerHost {
  private readonly log = new Logger(WebhookDeliveryProcessor.name);

  constructor(
    @InjectRepository(WebhookDelivery)
    private readonly deliveryRepo: Repository<WebhookDelivery>,
    private readonly secretRefService: SecretRefService,
    private readonly events: KFEventEmitterV2,
  ) {
    super();
  }

  async process(job: Job<WebhookDeliveryJobData>): Promise<void> {
    const { deliveryId, webhookUrl, webhookSecretRefId, body, flowId, organizationId, flowRunId } = job.data;
    const rawBody = JSON.stringify(body);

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
        // A configured-but-unresolvable signing secret is a permanent config
        // error (the ref won't start resolving on retry). Fail closed AND
        // non-retryable so we don't burn 5 attempts on a misconfiguration.
        await this.recordError(organizationId, flowId, flowRunId, `signing secret unresolvable: ${(err as Error).message}`);
        throw new UnrecoverableError(`Webhook signing secret ${webhookSecretRefId} unresolvable: ${(err as Error).message}`);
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
    let outcome: { ok: boolean; status: number; responseBody: string };
    try {
      outcome = await fetchPinned(
        webhookUrl,
        { method: 'POST', headers, body: rawBody, signal, redirect: 'error' },
        async (resp) => {
          // RES-SVC-11: `resp.text()` buffered the WHOLE body and only then
          // sliced to 1KB — a hostile or misconfigured receiver could make svc
          // materialize an unbounded response for a log field nobody reads past
          // a kilobyte. maxResponseBytes below caps the stream itself, so the
          // bytes past the cap are never read; a body that trips the cap yields
          // no excerpt rather than an unbounded read.
          const responseBody = await resp
            .text()
            .then((t) => t.slice(0, RESPONSE_BODY_CAP))
            .catch(() => '');
          return { ok: resp.ok, status: resp.status, responseBody };
        },
        // A little headroom over RESPONSE_BODY_CAP so a body just over 1KB still
        // yields its excerpt rather than erroring the read.
        { field: 'webhookUrl', maxResponseBytes: RESPONSE_BODY_CAP * 8 },
      );
    } catch (err) {
      if (err instanceof SsrfPolicyError) {
        this.log.warn(`webhook SSRF blocked: ${err.message}`);
        await this.recordError(organizationId, flowId, flowRunId, `SSRF blocked: ${err.message}`);
        throw new UnrecoverableError(`Webhook URL blocked by SSRF policy: ${err.message}`);
      }
      if (err instanceof RedirectPolicyError) {
        // A webhook receiver that responds with a redirect is a permanent config
        // error (we deliver a signed POST to a fixed URL; a redirect means it is
        // not accepting the delivery directly). Fail closed + non-retryable rather
        // than following it (SSRF) or spamming 5 ERROR rows.
        this.log.warn(`webhook redirect blocked: ${err.message}`);
        await this.recordError(organizationId, flowId, flowRunId, `redirect blocked: ${err.message}`);
        throw new UnrecoverableError(`Webhook URL returned a redirect (not followed): ${err.message}`);
      }
      // Transient network failure (DNS unreachable, connection reset, timeout):
      // retryable — keep BullMQ's backoff alive.
      this.sampledAttemptWarn(`webhook delivery failed deliveryId=${deliveryId}: ${(err as Error).message}`);
      throw err;
    }

    const latencyMs = Date.now() - startMs;

    await this.deliveryRepo.save(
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
        errorMessage: outcome.ok ? null : outcome.responseBody,
        direction: WebhookDirectionENUM.OUTBOUND,
      }),
    );

    if (!outcome.ok) {
      const err = new Error(`Webhook returned ${outcome.status}`);
      this.sampledAttemptWarn(`webhook delivery failed deliveryId=${deliveryId}: ${err.message}`);
      throw err; // BullMQ will retry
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
    // `UnrecoverableError` paths already wrote their own ERROR row before
    // throwing; they arrive here with attemptsMade below the cap.
    const maxAttempts = job.opts?.attempts ?? 1;
    const exhausted = err instanceof UnrecoverableError || job.attemptsMade >= maxAttempts;
    if (!exhausted) return;

    const { organizationId, flowId, flowRunId } = job.data;
    this.log.error(`webhook delivery permanently failed flow=${flowId} run=${flowRunId} attempts=${job.attemptsMade}: ${err.message}`);
    // Fire-and-forget: this is an event-handler callback, so neither the row
    // write nor the emit may throw out of it.
    void (async () => {
      if (!(err instanceof UnrecoverableError)) {
        await this.recordError(organizationId, flowId, flowRunId, `delivery abandoned after ${job.attemptsMade.toString()} attempts: ${err.message}`);
      }
      await this.events.sendMessage('webhook.outbound.permanentlyFailed', {
        organizationId,
        flowId,
        flowRunId,
        attempts: job.attemptsMade,
        reason: err.message.slice(0, RESPONSE_BODY_CAP),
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
          errorMessage: message.slice(0, RESPONSE_BODY_CAP),
          direction: WebhookDirectionENUM.OUTBOUND,
        }),
      )
      .catch((e) => this.log.error(`failed to record webhook delivery error: ${(e as Error).message}`));
  }
}
