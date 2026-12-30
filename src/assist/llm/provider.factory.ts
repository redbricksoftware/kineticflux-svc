import { BadRequestException, Injectable } from '@nestjs/common';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import type { Agent } from 'undici';
import { AssistProviderENUM } from '@kineticflux/shared-dto';
import type { LlmProvider, LlmCredential } from './types.js';
import { hideKeyInErrors } from './hideKey.js';
import { withoutVendorEnv } from './vendorEnv.js';
import { AnthropicProvider } from './anthropic.provider.js';
import { OpenAiProvider } from './openai.provider.js';
import { withLimitedAnswers } from './limitedAnswer.js';
import { resolveAndValidatePinnedTarget, buildPinnedAgent, pinnedFetch } from '../../shared/network/fetchPinned.js';

export interface ResolvedProviderConfig {
  provider: AssistProviderENUM;
  credential: LlmCredential;
}

/**
 * RES-SVC-15: explicit retry cap on both LLM SDK clients.
 *
 * Neither client set `maxRetries`, so both SDKs used their default of 2 — and
 * in both SDKs `timeout` applies PER ATTEMPT, not to the whole call. The
 * per-call constants the adapters advertise were therefore a third of the real
 * worst case: a 60s `ANTHROPIC_COMPLETE_TIMEOUT_MS` actually meant up to 3 ×
 * 60s ≈ 180s of wall clock, and every Assist SSE request inherited that.
 *
 * 1 (i.e. two attempts total) rather than 0: LLM APIs return 429/529 under
 * ordinary load and a single retry recovers most of them, which is worth one
 * extra attempt's latency. The effective worst case per SDK call is now 2 ×
 * the adapter's constant plus the SDK's backoff — 180s to open a stream, 240s
 * for a complete. Those are per-CALL bounds; the per-TURN bound across the dispatch loop is `TURN_BUDGET_MS` in
 * assist.service.ts, which is what actually caps an Assist request.
 *
 * This is the DEFAULT retry cap. METERED/billed callers MUST override it to
 * {@link METERED_LLM_MAX_RETRIES} (0) — see that constant for why a retry on a
 * billed call is a correctness bug, not just extra latency.
 */
export const LLM_CLIENT_MAX_RETRIES = 1;

/**
 * The retry cap every METERED (billed) Assist LLM call MUST use.
 *
 * The SDK's auto-retry fires on network errors and 5xx AFTER the request may
 * already have reached the provider and started generating. A retry then
 * double-GENERATES on the provider's bill. svc meters the org exactly once (the
 * usage POST is idempotency-keyed), so the org is charged once — but the
 * PLATFORM path pays its upstream provider TWICE and svc's own cost metric
 * undercounts the real spend. Every consumer of {@link buildLlmProvider} today
 * is a billed call whose real retry policy is owned elsewhere (the single-shot
 * diagnosis/quote/screen calls own it by being single-shot; the Assist dispatch
 * loop owns it per-turn), so losing the one SDK auto-retry is intended.
 */
export const METERED_LLM_MAX_RETRIES = 0;

/** Per-call knobs for {@link buildLlmProvider}. */
export interface BuildLlmProviderOptions {
  /**
   * SDK auto-retry cap for the client this call builds. Defaults to
   * {@link LLM_CLIENT_MAX_RETRIES}. Metered/billed callers pass
   * {@link METERED_LLM_MAX_RETRIES} (0) so an SDK retry can't double-generate on
   * the provider's bill.
   */
  maxRetries?: number;
}

/**
 * Build an `api_key` credential (Anthropic / OpenAI / Ollama) from a resolved
 * key + optional baseUrl. Consumers derive the LlmCredential at the call boundary
 * (Phase 1/2); Phase 3 moves credential construction into the resolver once AWS
 * (Bedrock) credentials exist.
 */
export function apiKeyCredential(apiKey: string, baseUrl: string | null): Extract<LlmCredential, { kind: 'api_key' }> {
  return { kind: 'api_key', apiKey, baseUrl };
}

function requireApiKey(cfg: ResolvedProviderConfig): Extract<LlmCredential, { kind: 'api_key' }> {
  if (cfg.credential.kind !== 'api_key') {
    throw new BadRequestException(`Assist provider ${cfg.provider} requires an api_key credential`);
  }
  return cfg.credential;
}

/**
 * A `fetch` implementation whose connections are pinned to `agent`'s pre-validated
 * addresses. Injected into the LLM SDK on the BYO-baseUrl path so the SDK's own HTTP
 * requests connect ONLY to the IP(s) we resolved+validated — closing the
 * validate-once/connect-again DNS-rebinding TOCTOU (SVC-SEC-048). Uses undici's OWN
 * `fetch` (`pinnedFetch`), version-matched to the package `Agent`; `globalThis.fetch`
 * throws `UND_ERR_INVALID_ARG` with a package Agent on Node 24/25 (see fetchPinned).
 *
 * REDIRECT SAFETY: `redirect:'error'` is set AFTER the `...init` spread so it
 * overrides any value the SDK passes and undici REJECTS any 3xx instead of
 * auto-following it. This matters because the pinned `Agent`'s `connect.lookup`
 * only intercepts HOSTNAMES — a `302 → http://169.254.169.254/…` (an IP literal in
 * `Location`) would skip the pin in `net.connect` and connect straight to the
 * metadata/RFC-1918 target, PAST the validation. That is the same redirect-vector
 * SSRF that SEC-003 fixed centrally inside `fetchPinned`; calling the low-level
 * `pinnedFetch` directly here (the SDK needs the raw streamed `Response`, so
 * `fetchPinned`'s consume-callback shape is impractical) would reintroduce it under
 * undici's default `redirect:'follow'`. LLM APIs (Anthropic / OpenAI-compatible /
 * Ollama) never legitimately redirect, so rejecting every redirect is the correct
 * minimal closure of the vector.
 */
function pinnedEgressFetch(agent: Agent): typeof fetch {
  return (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => pinnedFetch(input, { ...init, dispatcher: agent, redirect: 'error' } as RequestInit & { dispatcher: Agent });
}

/**
 * SSRF gate for an admin/user-supplied baseUrl (Ollama / Azure / custom endpoint).
 *
 * When a BYO baseUrl is present we resolve + validate + PIN it exactly ONCE via the
 * shared `fetchPinned` builder, then thread a pinned `fetch` into the SDK so every
 * request the SDK makes connects to the validated address — the SDK can no longer
 * re-resolve the hostname at connect time (the DNS-rebinding SSRF hole, reachable by
 * a non-admin FLOW_EDIT user via their per-user Assist Ollama baseUrl). Skipped when
 * there is no baseUrl (first-party provider host, e.g. the Anthropic API). The answers have the same limits either
 * way, see limitedAnswer.ts.
 *
 * Dev carve-out (ASSIST-OLLAMA-LOCAL): `allowPrivateTargets` is honored ONLY when
 * `isDeployedEnv()` is false, so a developer's `http://localhost:11434` still resolves
 * + pins in dev, while production/staging stay strict (loopback / RFC-1918 rejected).
 * `resolveAndValidatePinnedTarget` still resolves exactly once and pins even under the
 * carve-out, so DNS-rebinding is never reintroduced — dev only skips the blocklist.
 */
async function buildApiKeyClient<T>(cred: Extract<LlmCredential, { kind: 'api_key' }>, maxRetries: number, make: (opts: { apiKey: string; baseURL?: string; fetch: typeof fetch; maxRetries: number }) => T): Promise<T> {
  if (!cred.baseUrl) {
    return make({ apiKey: cred.apiKey, fetch: withLimitedAnswers(fetch), maxRetries });
  }
  const { url, addresses } = await resolveAndValidatePinnedTarget(cred.baseUrl, 'baseUrl', true);
  const agent = buildPinnedAgent(addresses);
  return make({ apiKey: cred.apiKey, baseURL: url, fetch: withLimitedAnswers(pinnedEgressFetch(agent)), maxRetries });
}

/**
 * The SDK sends the key as a bearer token. A proxy in front of someone's own server may
 * still read `X-Api-Key`, as earlier versions of the SDK sent it, so there both go out.
 */
function anthropicClient(opts: { apiKey: string; baseURL?: string; fetch?: typeof fetch; maxRetries: number }): Anthropic {
  return withoutVendorEnv(() => new Anthropic({ ...opts, ...(opts.baseURL ? { defaultHeaders: { 'X-Api-Key': opts.apiKey } } : {}) }));
}

/**
 * Maps a resolved Assist config (provider + credential) to the concrete
 * {@link LlmProvider} that executes the turn. A plain function so every Assist LLM
 * call site (AssistService, ComponentAssistService, pro-service-quote) can select
 * the provider without DI/constructor wiring. Anthropic + Ollama run on the
 * Anthropic SDK (Ollama = the Anthropic client pointed at a baseUrl); OpenAI runs
 * the Responses API; Bedrock lands in Phase 3.
 */
export async function buildLlmProvider(cfg: ResolvedProviderConfig, options?: BuildLlmProviderOptions): Promise<LlmProvider> {
  const maxRetries = options?.maxRetries ?? LLM_CLIENT_MAX_RETRIES;
  switch (cfg.provider) {
    case AssistProviderENUM.ANTHROPIC:
    case AssistProviderENUM.OLLAMA:
      return hideKeyInErrors(new AnthropicProvider(await buildApiKeyClient(requireApiKey(cfg), maxRetries, anthropicClient), cfg.provider === AssistProviderENUM.OLLAMA ? 'ollama' : 'anthropic'), requireApiKey(cfg).apiKey);
    case AssistProviderENUM.OPENAI:
      return hideKeyInErrors(new OpenAiProvider(await buildApiKeyClient(requireApiKey(cfg), maxRetries, (o) => withoutVendorEnv(() => new OpenAI(o)))), requireApiKey(cfg).apiKey);
    default:
      // BEDROCK is added in Phase 3. Fail closed for anything else.
      throw new BadRequestException(`Assist provider ${String(cfg.provider)} is not yet supported`);
  }
}

/**
 * Thin injectable wrapper over {@link buildLlmProvider} with a test-override seam.
 * Services call `buildLlmProvider` directly; this exists for DI consumers + tests.
 */
@Injectable()
export class ProviderFactory {
  private overrideForTest?: LlmProvider;

  /** Test seam — inject a fake LlmProvider. NEVER call from production paths. */
  setOverrideForTest(p: LlmProvider): void {
    this.overrideForTest = p;
  }

  async forResolvedConfig(cfg: ResolvedProviderConfig, options?: BuildLlmProviderOptions): Promise<LlmProvider> {
    return this.overrideForTest ?? (await buildLlmProvider(cfg, options));
  }
}
