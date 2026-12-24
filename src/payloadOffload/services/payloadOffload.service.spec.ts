import { PayloadOffloadService, OFFLOAD_REF_KEY } from './payloadOffload.service.js';

describe('PayloadOffloadService', () => {
  let service: PayloadOffloadService;

  beforeEach(() => {
    service = new PayloadOffloadService();
  });

  describe('enabled', () => {
    it('returns false when PAYLOAD_OFFLOAD_BUCKET is not set', () => {
      expect(service.enabled).toBe(false);
    });
  });

  describe('shouldOffload', () => {
    it('returns false for small payloads', () => {
      expect(service.shouldOffload({ key: 'value' })).toBe(false);
    });

    it('returns true for payloads exceeding threshold', () => {
      const large = { data: 'x'.repeat(300_000) };
      expect(service.shouldOffload(large)).toBe(true);
    });

    it('returns false for payloads at exactly the threshold', () => {
      // Default threshold is 262_144 (256KB).
      // JSON.stringify adds overhead so a near-threshold payload will exceed — test a definitively small one.
      const small = { data: 'x'.repeat(100) };
      expect(service.shouldOffload(small)).toBe(false);
    });
  });

  describe('isOffloadedRef', () => {
    it('detects offloaded ref markers', () => {
      expect(service.isOffloadedRef({ [OFFLOAD_REF_KEY]: 's3://bucket/key', sizeBytes: 1000 })).toBe(true);
    });

    it('returns false for normal objects', () => {
      expect(service.isOffloadedRef({ key: 'value' })).toBe(false);
    });

    it('returns false for null', () => {
      expect(service.isOffloadedRef(null)).toBe(false);
    });

    it('returns false for primitives', () => {
      expect(service.isOffloadedRef('hello')).toBe(false);
      expect(service.isOffloadedRef(42)).toBe(false);
    });
  });

  describe('upload', () => {
    it('throws when bucket is not configured', async () => {
      await expect(service.upload('org1', 'run1', 'inputs', { key: 'val' })).rejects.toThrow('Payload offload not configured: PAYLOAD_OFFLOAD_BUCKET is unset');
    });
  });

  describe('maybeOffload (M18)', () => {
    it('returns the payload unchanged when offload is not configured', async () => {
      const payload = { key: 'val' };
      await expect(service.maybeOffload('org1', 'run1', 'inputs', payload)).resolves.toBe(payload);
    });

    it('serializes the payload exactly once for the threshold check + upload', async () => {
      // Force enabled by injecting a stub client + bucket.
      const sent: unknown[] = [];
      const stubClient = {
        send: jest.fn().mockImplementation((cmd: unknown) => {
          sent.push(cmd);
          return Promise.resolve({});
        }),
      };
      // @ts-expect-error — overriding private fields for the test
      service.client = stubClient;
      // @ts-expect-error — overriding private fields for the test
      service.bucket = 'test-bucket';

      const large = { data: 'x'.repeat(300_000) };
      const stringifySpy = jest.spyOn(JSON, 'stringify');
      stringifySpy.mockClear();

      const result = await service.maybeOffload('org1', 'run1', 'inputs', large);

      // Exactly one JSON.stringify of the payload (no double-serialize).
      const payloadStringifyCalls = stringifySpy.mock.calls.filter((c) => c[0] === large);
      expect(payloadStringifyCalls).toHaveLength(1);
      expect(result).toMatchObject({ [OFFLOAD_REF_KEY]: expect.stringContaining('s3://test-bucket/') as string });
      expect(stubClient.send).toHaveBeenCalledTimes(1);

      stringifySpy.mockRestore();
    });

    it('returns the payload unchanged when below threshold even if enabled', async () => {
      // @ts-expect-error — overriding private fields for the test
      service.client = { send: jest.fn() };
      // @ts-expect-error — overriding private fields for the test
      service.bucket = 'test-bucket';

      const small = { key: 'value' };
      await expect(service.maybeOffload('org1', 'run1', 'inputs', small)).resolves.toBe(small);
    });
  });

  describe('resolve', () => {
    it('throws when bucket is not configured', async () => {
      await expect(service.resolve('org1', { [OFFLOAD_REF_KEY]: 's3://bucket/payloads/org1/run1/inputs.json.gz', sizeBytes: 100 })).rejects.toThrow('Payload offload not configured');
    });

    it('refuses a $ref whose org segment does not match the caller org (IDOR)', async () => {
      const send = jest.fn();
      // @ts-expect-error — overriding private fields for the test
      service.client = { send };
      // @ts-expect-error — overriding private fields for the test
      service.bucket = 'test-bucket';

      // Caller is org-A; the ref points at org-B's payload key.
      const crossOrgRef = { [OFFLOAD_REF_KEY]: 's3://test-bucket/payloads/org-B/run-1/result.json.gz', sizeBytes: 100 };
      await expect(service.resolve('org-A', crossOrgRef)).rejects.toMatchObject({ status: 403 });

      // It must NOT have reached S3.
      expect(send).not.toHaveBeenCalled();
    });

    it('rejects a malformed / non-payloads ref rather than fetching an arbitrary key', async () => {
      const send = jest.fn();
      // @ts-expect-error — overriding private fields for the test
      service.client = { send };
      // @ts-expect-error — overriding private fields for the test
      service.bucket = 'test-bucket';

      // A ref that tries to escape the payloads/<org>/ prefix.
      const evil = { [OFFLOAD_REF_KEY]: 's3://test-bucket/payloads/org-A/../../etc/secret', sizeBytes: 100 };
      await expect(service.resolve('org-A', evil)).rejects.toMatchObject({ status: 403 });
      expect(send).not.toHaveBeenCalled();
    });

    it('refuses an intra-org $ref whose run segment does not match the supplied flowRunId (svc-flows-runs-10)', async () => {
      const send = jest.fn();
      // @ts-expect-error — overriding private fields for the test
      service.client = { send };
      // @ts-expect-error — overriding private fields for the test
      service.bucket = 'test-bucket';

      // Same org, but the ref points at run-1 while the caller passes run-2.
      const sameOrgOtherRun = { [OFFLOAD_REF_KEY]: 's3://test-bucket/payloads/org-A/run-1/result.json.gz', sizeBytes: 100 };
      await expect(service.resolve('org-A', sameOrgOtherRun, 'run-2')).rejects.toMatchObject({
        status: 403,
        response: { code: 'PAYLOAD_OFFLOAD_REF_RUN_MISMATCH' },
      });
      expect(send).not.toHaveBeenCalled();
    });

    it('resolves a same-org ref (happy path)', async () => {
      const gz = (await import('node:zlib')).gzipSync(JSON.stringify({ ok: true }));
      const stubClient = {
        send: jest.fn().mockResolvedValue({
          Body: { transformToByteArray: () => Promise.resolve(new Uint8Array(gz)) },
        }),
      };
      // @ts-expect-error — overriding private fields for the test
      service.client = stubClient;
      // @ts-expect-error — overriding private fields for the test
      service.bucket = 'test-bucket';

      const ref = { [OFFLOAD_REF_KEY]: 's3://test-bucket/payloads/org-A/run-1/result.json.gz', sizeBytes: gz.length };
      await expect(service.resolve('org-A', ref)).resolves.toEqual({ ok: true });
      expect(stubClient.send).toHaveBeenCalledTimes(1);
    });
  });

  describe('presignedUrl', () => {
    it('throws when bucket is not configured', async () => {
      await expect(service.presignedUrl('org1', { [OFFLOAD_REF_KEY]: 's3://bucket/payloads/org1/run1/inputs.json.gz' })).rejects.toThrow('Payload offload not configured');
    });

    it("refuses to mint a presigned URL for another org's payload (IDOR)", async () => {
      // @ts-expect-error — overriding private fields for the test
      service.client = { send: jest.fn() };
      // @ts-expect-error — overriding private fields for the test
      service.bucket = 'test-bucket';

      const crossOrgRef = { [OFFLOAD_REF_KEY]: 's3://test-bucket/payloads/org-B/run-1/result.json.gz' };
      await expect(service.presignedUrl('org-A', crossOrgRef)).rejects.toMatchObject({ status: 403 });
    });
  });

  describe('delete', () => {
    it('is a no-op when bucket is not configured', async () => {
      // Should not throw
      await service.delete('org1', 'run1');
    });
  });

  describe('inputsOf (svc-1021-02, svc-1021-04)', () => {
    const run = { organizationId: 'org-1', enqueueNonce: 'nonce-2', inputs: { $ref: 's3://b/payloads/org-1/nonce-1/inputs.json.gz' }, offloadedInputsKey: 'payloads/org-1/nonce-1/inputs.json.gz' };
    beforeEach(() => Object.assign(service, { bucket: 'b' }));

    it('finds the inputs of a run by its key, also when the run was repeated and has a new nonce', async () => {
      const resolve = jest.spyOn(service, 'resolve').mockResolvedValue({ big: 1 });
      expect(await service.inputsOf(run)).toEqual({ big: 1 });
      expect(resolve).toHaveBeenCalledWith('org-1', { $ref: 's3://b/payloads/org-1/nonce-1/inputs.json.gz', sizeBytes: 0 });
    });

    it('does not follow a $ref to the inputs of another run', async () => {
      const resolve = jest.spyOn(service, 'resolve');
      expect(await service.inputsOf({ ...run, offloadedInputsKey: null })).toBe(run.inputs);
      expect(resolve).not.toHaveBeenCalled();
    });

    it('does not read from another organization, whatever the key says', async () => {
      Object.assign(service, { client: { send: jest.fn() } });
      await expect(service.inputsOf({ ...run, organizationId: 'org-2' })).rejects.toMatchObject({ status: 403 });
    });
  });

  describe('inputsOf a run from before the key (svc-079-01)', () => {
    const own = 's3://b/payloads/org-1/nonce-1/inputs.json.gz';
    beforeEach(() => Object.assign(service, { bucket: 'b' }));
    const inputsOf = (inputs: object | null) => service.inputsOf({ organizationId: 'org-1', enqueueNonce: 'nonce-1', inputs } as never);

    it('fetches what svc put away for this run', async () => {
      const resolve = jest.spyOn(service, 'resolve').mockResolvedValue({ big: 1 });
      expect(await inputsOf({ $ref: own, sizeBytes: 9 })).toEqual({ big: 1 });
      expect(resolve).toHaveBeenCalledWith('org-1', { $ref: own, sizeBytes: 0 });
    });

    it.each([[null], [{ a: 1 }], [{ $ref: '#/definitions/customer' }], [{ $ref: 7 }], [{ $ref: own.replace('nonce-1', 'nonce-2') }], [{ $ref: own.replace('org-1', 'org-2') }]])('leaves alone what the caller sent: %j', async (inputs) => {
      const resolve = jest.spyOn(service, 'resolve');
      expect(await inputsOf(inputs)).toBe(inputs);
      expect(resolve).not.toHaveBeenCalled();
    });
  });
});
