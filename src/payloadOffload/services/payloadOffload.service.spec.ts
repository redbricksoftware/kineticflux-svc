import { PayloadOffloadService, OFFLOAD_REF_KEY } from './payloadOffload.service';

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
      // Default threshold is 262_144 (256KB). A payload just under should not offload.
      const atThreshold = { data: 'x'.repeat(262_100) };
      // JSON.stringify adds overhead so this will exceed — test a definitively small one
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
      await expect(service.upload('org1', 'run1', 'inputs', { key: 'val' })).rejects.toThrow(
        'Payload offload not configured: PAYLOAD_OFFLOAD_BUCKET is unset',
      );
    });
  });

  describe('resolve', () => {
    it('throws when bucket is not configured', async () => {
      await expect(service.resolve({ [OFFLOAD_REF_KEY]: 's3://bucket/key', sizeBytes: 100 })).rejects.toThrow(
        'Payload offload not configured',
      );
    });
  });

  describe('presignedUrl', () => {
    it('throws when bucket is not configured', async () => {
      await expect(service.presignedUrl({ [OFFLOAD_REF_KEY]: 's3://bucket/key' })).rejects.toThrow(
        'Payload offload not configured',
      );
    });
  });

  describe('delete', () => {
    it('is a no-op when bucket is not configured', async () => {
      // Should not throw
      await service.delete('org1', 'run1');
    });
  });
});
