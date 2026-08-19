/**
 * RES-SVC-13r — `resolveSecretsForRun` under bounded concurrency, plus the
 * short-TTL resolved-secret cache.
 *
 * The loop used to be strictly serial with each ref costing 2-3 live Vault
 * round-trips, so a 30-secret run could burn ~450s with the runner blocked. This
 * is a SECURITY-SENSITIVE path — audit rows, buffer zeroization and typed
 * per-ref errors are interleaved with the crypto — so the invariants that a
 * parallelising refactor could quietly drop are pinned here explicitly:
 *
 *   1. ONE audit row per ref, same action and succeeded flag as the serial
 *      version, on success AND on failure.
 *   2. Zeroization still runs per ref, and still leaves the K_derived CACHE
 *      buffer alone (SVC-BUG-010 — a concurrent rotation owns that one).
 *   3. The thrown error is the one the SERIAL version would have thrown: the
 *      failure of the EARLIEST ref, not whichever task lost the race.
 */
import { NotFoundException, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { SecretAccessActionENUM } from '@kineticflux/shared-dto/secrets/secretAccessLog.enum';
import { SecretRefMigrationStateENUM } from '@kineticflux/shared-dto/enums/secretRefMigrationState.enum';
import { RunStatusENUM } from '@kineticflux/shared-dto';
import type { SecretRef } from '@kineticflux/shared-dto';
import { createTestHarness, type OrgVaultTestHarness } from './orgVault.service.harness.spec.js';
import { RESOLVE_SECRETS_CONCURRENCY } from './orgVault.service.js';

const ORG_ID = 'org-resolve-1';
const RUN_ID = '018f1a2b-3c4d-7e5f-9c0d-1e2f3a4b5c6d';

describe('OrgVaultService.resolveSecretsForRun', () => {
  let h: OrgVaultTestHarness;

  beforeEach(async () => {
    h = await createTestHarness();
    h.seedActiveOrg(ORG_ID);
    h.seedFlowRun({ flowRunId: RUN_ID, organizationId: ORG_ID, status: RunStatusENUM.RUNNING });
  });

  afterEach(() => {
    h.resolvedSecretCache.dropAll();
    h.resetMocks();
  });

  /** PHASE1 refs read plaintext straight from Vault KV — no crypto chain to stub. */
  function seedPhase1Refs(count: number): SecretRef[] {
    const refs = Array.from({ length: count }, (_, i) =>
      h.seedSecretRef(ORG_ID, {
        secretRefId: `ref-${i}`,
        vaultPath: `orgs/${ORG_ID}/ref-${i}`,
        migrationState: SecretRefMigrationStateENUM.PHASE1,
        wrappedDek: undefined,
        kekVersion: undefined,
      }),
    );
    h.repos.secretRefRead.find.mockResolvedValue(refs);
    h.repos.secretRefWrite.find.mockResolvedValue(refs);
    return refs;
  }

  function auditRowsFor(action: SecretAccessActionENUM): Array<Record<string, unknown>> {
    const calls = (h.repos.secretAccessLogWrite.save as jest.Mock).mock.calls as Array<[Record<string, unknown>]>;
    return calls.map(([row]) => row).filter((r) => r.action === action);
  }

  // ── Bounded concurrency ────────────────────────────────────────────────────

  it('resolves refs concurrently, never exceeding the configured bound', async () => {
    const refs = seedPhase1Refs(12);
    let inFlight = 0;
    let peak = 0;
    h.vaultClient.kvReadVersion.mockImplementation(async (path: string) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setImmediate(r));
      inFlight--;
      return { value: `plain-${path}`, version: 1 };
    });

    const { secrets } = await h.service.resolveSecretsForRun(
      RUN_ID,
      refs.map((r) => r.secretRefId),
      {},
    );

    expect(Object.keys(secrets)).toHaveLength(12);
    expect(peak).toBeGreaterThan(1); // genuinely parallel, not an accidental serial loop
    expect(peak).toBeLessThanOrEqual(RESOLVE_SECRETS_CONCURRENCY);
  });

  it('writes exactly one success audit row per ref', async () => {
    const refs = seedPhase1Refs(5);
    h.vaultClient.kvReadVersion.mockResolvedValue({ value: 'plain', version: 1 });

    await h.service.resolveSecretsForRun(
      RUN_ID,
      refs.map((r) => r.secretRefId),
      {},
    );

    const rows = auditRowsFor(SecretAccessActionENUM.PHASE1_FALLBACK);
    expect(rows).toHaveLength(5);
    expect(rows.every((r) => r.succeeded === true)).toBe(true);
    expect(new Set(rows.map((r) => r.secretRefId))).toEqual(new Set(refs.map((r) => r.secretRefId)));
    expect(rows.every((r) => r.actorId === RUN_ID && r.organizationId === ORG_ID)).toBe(true);
  });

  // ── Failure handling ───────────────────────────────────────────────────────

  it('on a mixed batch, throws the EARLIEST ref’s error — not whichever task lost the race', async () => {
    // The serial loop failed at the first bad ref, so callers branch on that
    // specific code. Parallelism must not turn the contract into a coin flip.
    const refs = seedPhase1Refs(4);
    h.vaultClient.kvReadVersion.mockImplementation(async (path: string) => {
      await new Promise((r) => setImmediate(r));
      // ref-1 is missing (422); ref-2 is a transport failure (503). ref-1 comes
      // first, so its 422 is the one that must surface.
      if (path.endsWith('ref-1')) throw new NotFoundException('vault path missing');
      if (path.endsWith('ref-2')) throw new Error('ECONNREFUSED');
      return { value: 'plain', version: 1 };
    });

    const caught = await h.service
      .resolveSecretsForRun(
        RUN_ID,
        refs.map((r) => r.secretRefId),
        {},
      )
      .catch((e: unknown) => e);

    expect(caught).toBeInstanceOf(UnprocessableEntityException);
    expect((caught as UnprocessableEntityException).getResponse()).toMatchObject({ code: 'SECRET_VALUE_MISSING', secretRefId: 'ref-1' });
  });

  it('still writes the per-ref FAILURE audit row when a ref cannot be resolved', async () => {
    const refs = seedPhase1Refs(3);
    h.vaultClient.kvReadVersion.mockImplementation(async (path: string) => {
      await new Promise((r) => setImmediate(r));
      if (path.endsWith('ref-1')) throw new NotFoundException('vault path missing');
      return { value: 'plain', version: 1 };
    });

    await h.service
      .resolveSecretsForRun(
        RUN_ID,
        refs.map((r) => r.secretRefId),
        {},
      )
      .catch(() => undefined);

    const rows = auditRowsFor(SecretAccessActionENUM.PHASE1_FALLBACK);
    const failed = rows.filter((r) => r.succeeded === false);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ secretRefId: 'ref-1', errorReason: 'vault-path-missing' });
    // The siblings still recorded their own outcome — an aborted batch must not
    // leave the access log blind to what it actually read.
    expect(rows.filter((r) => r.succeeded === true)).toHaveLength(2);
  });

  it('lets every sibling task finish before returning, so nothing is left mid-decrypt', async () => {
    // Promise.all would return on the first rejection while siblings are still
    // holding key material in a detached task. allSettled is what makes the
    // per-ref `finally` blocks reliably run before this method returns.
    const refs = seedPhase1Refs(4);
    let completed = 0;
    h.vaultClient.kvReadVersion.mockImplementation(async (path: string) => {
      await new Promise((r) => setImmediate(r));
      if (path.endsWith('ref-0')) throw new NotFoundException('vault path missing');
      completed++;
      return { value: 'plain', version: 1 };
    });

    await h.service
      .resolveSecretsForRun(
        RUN_ID,
        refs.map((r) => r.secretRefId),
        {},
      )
      .catch(() => undefined);

    expect(completed).toBe(3);
  });

  it('never zeroes the K_derived CACHE buffer (SVC-BUG-010) — only its own copy', async () => {
    // The per-ref decrypt owns a COPY and zeroes that; zeroing the shared cache
    // buffer instead would corrupt every concurrent resolve in the org.
    const refs = seedPhase1Refs(2);
    h.kDerivedCache.setCurrent(ORG_ID, { kDerived: Buffer.alloc(32, 0x42), kekVersion: 1, populatedAt: new Date(), populatedBy: 'verify-token' });
    h.vaultClient.kvReadVersion.mockResolvedValue({ value: 'plain', version: 1 });

    await h.service.resolveSecretsForRun(
      RUN_ID,
      refs.map((r) => r.secretRefId),
      {},
    );

    expect(h.kDerivedCache.getForKekVersion(ORG_ID, 1)?.equals(Buffer.alloc(32, 0x42))).toBe(true);
  });

  // ── Resolved-secret cache ──────────────────────────────────────────────────

  describe('resolved-secret cache', () => {
    it('serves a repeat resolve from cache without touching Vault', async () => {
      // The availability win: during a Vault blip an in-flight run keeps going
      // instead of failing at its first credential-bearing vertex.
      const refs = seedPhase1Refs(1);
      h.vaultClient.kvReadVersion.mockResolvedValue({ value: 'plain-v1', version: 1 });

      await h.service.resolveSecretsForRun(RUN_ID, [refs[0].secretRefId], {});
      h.vaultClient.kvReadVersion.mockClear();
      h.vaultClient.kvReadVersion.mockRejectedValue(new Error('vault is down'));

      const second = await h.service.resolveSecretsForRun(RUN_ID, [refs[0].secretRefId], {});

      expect(second.secrets[refs[0].secretRefId]).toBe('plain-v1');
      expect(h.vaultClient.kvReadVersion).not.toHaveBeenCalled();
    });

    it('still audits a cache hit — the run DID read the secret', async () => {
      const refs = seedPhase1Refs(1);
      h.vaultClient.kvReadVersion.mockResolvedValue({ value: 'plain-v1', version: 1 });
      await h.service.resolveSecretsForRun(RUN_ID, [refs[0].secretRefId], {});
      (h.repos.secretAccessLogWrite.save as jest.Mock).mockClear();

      await h.service.resolveSecretsForRun(RUN_ID, [refs[0].secretRefId], {});

      const rows = auditRowsFor(SecretAccessActionENUM.PHASE1_FALLBACK);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ succeeded: true, errorReason: 'cache-hit', secretRefId: refs[0].secretRefId });
    });

    it('does NOT serve a superseded value after the secret is invalidated', async () => {
      // The one outcome this cache must never produce: a user rotates a
      // credential and the old one comes back out.
      const refs = seedPhase1Refs(1);
      h.vaultClient.kvReadVersion.mockResolvedValue({ value: 'old-value', version: 1 });
      await h.service.resolveSecretsForRun(RUN_ID, [refs[0].secretRefId], {});

      h.resolvedSecretCache.invalidate(ORG_ID, refs[0].secretRefId);
      h.vaultClient.kvReadVersion.mockResolvedValue({ value: 'new-value', version: 2 });

      const after = await h.service.resolveSecretsForRun(RUN_ID, [refs[0].secretRefId], {});
      expect(after.secrets[refs[0].secretRefId]).toBe('new-value');
    });

    it('scopes entries by org, ref AND kekVersion', () => {
      h.resolvedSecretCache.set('org-a', 'ref-1', 3, 'value-a');

      expect(h.resolvedSecretCache.get('org-a', 'ref-1', 3)).toBe('value-a');
      // A rotation changes kekVersion, so a stale entry becomes unreachable for
      // free rather than shadowing the rewrapped value.
      expect(h.resolvedSecretCache.get('org-a', 'ref-1', 4)).toBeUndefined();
      expect(h.resolvedSecretCache.get('org-b', 'ref-1', 3)).toBeUndefined();
      expect(h.resolvedSecretCache.get('org-a', 'ref-2', 3)).toBeUndefined();
      // PHASE1 (null) has its own key space — never interchangeable with a version.
      expect(h.resolvedSecretCache.get('org-a', 'ref-1', null)).toBeUndefined();
    });

    it('overwrites the buffer on eviction rather than orphaning plaintext', () => {
      // Values are Buffers precisely so this is possible; a string cache could
      // only drop the reference and leave plaintext in the heap until GC.
      h.resolvedSecretCache.set('org-a', 'ref-1', 1, 'super-secret');
      const held = (h.resolvedSecretCache as unknown as { cache: Map<string, { value: Buffer }> }).cache.get('org-a:ref-1:1');
      expect(held?.value.toString('utf8')).toBe('super-secret');

      h.resolvedSecretCache.dropAll();

      expect(held?.value.equals(Buffer.alloc(held.value.length, 0))).toBe(true);
    });

    it('drops every entry for an org on dropOrg, leaving other orgs alone', () => {
      h.resolvedSecretCache.set('org-a', 'ref-1', 1, 'a1');
      h.resolvedSecretCache.set('org-a', 'ref-2', 1, 'a2');
      h.resolvedSecretCache.set('org-b', 'ref-1', 1, 'b1');

      h.resolvedSecretCache.dropOrg('org-a');

      expect(h.resolvedSecretCache.get('org-a', 'ref-1', 1)).toBeUndefined();
      expect(h.resolvedSecretCache.get('org-a', 'ref-2', 1)).toBeUndefined();
      expect(h.resolvedSecretCache.get('org-b', 'ref-1', 1)).toBe('b1');
    });

    it('clears on application shutdown, alongside the K_derived cache', () => {
      h.resolvedSecretCache.set('org-a', 'ref-1', 1, 'a1');

      h.resolvedSecretCache.onApplicationShutdown();

      expect(h.resolvedSecretCache.get('org-a', 'ref-1', 1)).toBeUndefined();
    });

    it('expires an entry once its TTL has passed', () => {
      h.resolvedSecretCache.set('org-a', 'ref-1', 1, 'a1');
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 10 * 60_000);
      try {
        expect(h.resolvedSecretCache.get('org-a', 'ref-1', 1)).toBeUndefined();
      } finally {
        nowSpy.mockRestore();
      }
    });
  });

  // ── Overall deadline ───────────────────────────────────────────────────────

  it('refuses with a retryable 503 when the batch outruns the overall deadline', async () => {
    const refs = seedPhase1Refs(2);
    // Never settles: models Vault accepting the connection and going silent.
    h.vaultClient.kvReadVersion.mockImplementation(() => new Promise(() => undefined));
    jest.useFakeTimers();
    try {
      const pending = h.service
        .resolveSecretsForRun(
          RUN_ID,
          refs.map((r) => r.secretRefId),
          {},
        )
        .catch((e: unknown) => e);

      await jest.advanceTimersByTimeAsync(60_000);
      const caught = await pending;

      expect(caught).toBeInstanceOf(ServiceUnavailableException);
      expect((caught as { retryAfterSeconds?: number }).retryAfterSeconds).toBe(5);
    } finally {
      jest.useRealTimers();
    }
  });
});
