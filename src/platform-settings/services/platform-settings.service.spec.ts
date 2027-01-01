import { Repository } from 'typeorm';
import { PlatformSetting } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { PlatformSettingsService } from './platform-settings.service.js';

type MockWriteRepo = jest.Mocked<Pick<Repository<PlatformSetting>, 'createQueryBuilder' | 'findOne'>>;
type MockReadRepo = jest.Mocked<Pick<Repository<PlatformSetting>, 'findOne' | 'find'>>;

function buildQueryBuilderChain(executeResult: unknown) {
  const qb = {
    insert: jest.fn().mockReturnThis(),
    into: jest.fn().mockReturnThis(),
    values: jest.fn().mockReturnThis(),
    orUpdate: jest.fn().mockReturnThis(),
    execute: jest.fn().mockResolvedValue(executeResult),
  };
  return qb;
}

describe('PlatformSettingsService', () => {
  let svc: PlatformSettingsService;
  let writeRepo: MockWriteRepo;
  let readRepo: MockReadRepo;
  let events: { emit: jest.Mock };

  beforeEach(() => {
    writeRepo = { createQueryBuilder: jest.fn(), findOne: jest.fn().mockResolvedValue(null) };
    events = { emit: jest.fn() };
    readRepo = {
      findOne: jest.fn(),
      find: jest.fn(),
    };
    // Cast to full Repository<PlatformSetting> — only the mocked methods are exercised.
    svc = new PlatformSettingsService(writeRepo as unknown as Repository<PlatformSetting>, readRepo as unknown as Repository<PlatformSetting>, events as unknown as KFEventEmitterV2);
  });

  describe('get()', () => {
    it('returns the value when the key exists', async () => {
      const row: Partial<PlatformSetting> = { key: 'vertex_payload_retention_days', value: '30' };
      (readRepo.findOne as jest.Mock).mockResolvedValue(row);

      const result = await svc.get('vertex_payload_retention_days');

      expect(readRepo.findOne).toHaveBeenCalledWith({ where: { key: 'vertex_payload_retention_days' } });
      expect(result).toBe('30');
    });

    it('returns null when key is missing', async () => {
      (readRepo.findOne as jest.Mock).mockResolvedValue(null);

      const result = await svc.get('nonexistent_key');

      expect(result).toBeNull();
    });

    it('uses the read replica repo, not the write repo', async () => {
      (readRepo.findOne as jest.Mock).mockResolvedValue(null);

      await svc.get('some_key');

      expect(readRepo.findOne).toHaveBeenCalledTimes(1);
      expect(writeRepo.createQueryBuilder).not.toHaveBeenCalled();
    });
  });

  describe('getInt()', () => {
    it('parses a valid integer value', async () => {
      (readRepo.findOne as jest.Mock).mockResolvedValue({ key: 'k', value: '42' });

      const result = await svc.getInt('k', 10);

      expect(result).toBe(42);
    });

    it('truncates a float value', async () => {
      (readRepo.findOne as jest.Mock).mockResolvedValue({ key: 'k', value: '7.9' });

      const result = await svc.getInt('k', 0);

      expect(result).toBe(7);
    });

    it('falls back to fallback when value is non-numeric', async () => {
      (readRepo.findOne as jest.Mock).mockResolvedValue({ key: 'k', value: 'banana' });

      const result = await svc.getInt('k', 99);

      expect(result).toBe(99);
    });

    it('falls back to fallback when key is missing', async () => {
      (readRepo.findOne as jest.Mock).mockResolvedValue(null);

      const result = await svc.getInt('missing', 5);

      expect(result).toBe(5);
    });
  });

  // A blank, 0 or negative number of days deleted the payloads of all organizations.
  describe('a number setting that is not a usable number (svc-080-02)', () => {
    const DAYS = 'vertex_payload_retention_days';
    it.each(['', '  ', '0', '0.5', '-1', '-Infinity', 'banana'])('%j is read as the fallback', async (value) => {
      (readRepo.findOne as jest.Mock).mockResolvedValue({ key: DAYS, value });
      expect(await svc.getInt(DAYS, 30)).toBe(30);
    });

    it.each(['', '  ', '0', '0.5', '30.9', '-1', 'banana', null, undefined, []])('%j is not saved', async (value) => {
      await expect(svc.set(DAYS, value as string)).rejects.toMatchObject({ status: 400, message: expect.stringContaining(DAYS) as unknown });
      await expect(svc.set('schema_validate_timeout_ms', value as string)).rejects.toMatchObject({ status: 400 });
      expect(writeRepo.createQueryBuilder).not.toHaveBeenCalled();
    });
  });

  // The database reads this one itself, and would take 600 for what it cannot read. (D117)
  it.each(['', '-1', '1e3', '0x10', '600.5', '9999999999', 'many'])('does not save %j as the allowance for lost compute, but does save 0', async (value) => {
    const KEY = 'compute_loss_allowance_minutes';
    (writeRepo.findOne as jest.Mock).mockResolvedValue(null);
    (writeRepo.createQueryBuilder as jest.Mock).mockReturnValue(buildQueryBuilderChain({ raw: [] }));
    await expect(svc.set(KEY, value)).rejects.toMatchObject({ status: 400, message: expect.stringContaining(KEY) as unknown });
    expect(writeRepo.createQueryBuilder).not.toHaveBeenCalled();
    await expect(svc.set(KEY, '0')).resolves.toBeUndefined();
  });

  describe('set() is audited (svc-080-03)', () => {
    const save = async (key: string, old: string | null, value: string): Promise<unknown> => {
      writeRepo.createQueryBuilder.mockReturnValue(buildQueryBuilderChain({ raw: [] }) as unknown as ReturnType<Repository<PlatformSetting>['createQueryBuilder']>);
      writeRepo.findOne.mockResolvedValue(old === null ? null : ({ key, value: old } as PlatformSetting));
      await svc.set(key, value, { userId: 'admin-1', role: 'SUPER_ADMIN' });
      return events.emit.mock.calls.at(-1);
    };

    it('tells who changed what from what to what', async () => {
      expect(await save('vertex_payload_retention_days', '30', '60')).toEqual(['platform_setting.updated', { key: 'vertex_payload_retention_days', oldValue: '30', newValue: '60', actorUserId: 'admin-1', actorRole: 'SUPER_ADMIN' }]);
      expect(await save('maintenance_mode', null, 'true')).toEqual(['platform_setting.updated', expect.objectContaining({ oldValue: null, newValue: 'true' })]);
    });

    it('never tells a secret, the old one included', async () => {
      const token = 'sk_' + 'live_abcdefghijklmnopqrstuvwxyz0123456789';
      expect(await save('openai_api_key', 'old', 'new')).toEqual(['platform_setting.updated', expect.objectContaining({ oldValue: '[hidden]', newValue: '[hidden]' })]);
      expect(await save('some_config', token, 'plain')).toEqual(['platform_setting.updated', expect.objectContaining({ oldValue: '[hidden]', newValue: 'plain' })]);
    });
  });

  describe('set()', () => {
    it('calls createQueryBuilder with upsert chain', async () => {
      const qb = buildQueryBuilderChain({ raw: [] });
      (writeRepo.createQueryBuilder as jest.Mock).mockReturnValue(qb);

      await svc.set('vertex_payload_retention_days', '60', { userId: 'user-123' });

      expect(writeRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
      expect(qb.insert).toHaveBeenCalled();
      expect(qb.into).toHaveBeenCalledWith(PlatformSetting);
      expect(qb.values).toHaveBeenCalledWith(expect.objectContaining({ key: 'vertex_payload_retention_days', value: '60', updatedBy: 'user-123' }));
      expect(qb.orUpdate).toHaveBeenCalledWith(['value', 'updatedBy', 'updatedAt'], ['key']);
      expect(qb.execute).toHaveBeenCalled();
    });

    it('passes null updatedBy when there is no actor', async () => {
      const qb = buildQueryBuilderChain({ raw: [] });
      (writeRepo.createQueryBuilder as jest.Mock).mockReturnValue(qb);

      await svc.set('some_key', 'value');

      expect(qb.values).toHaveBeenCalledWith(expect.objectContaining({ updatedBy: null }));
    });

    it('uses the write repo, not the read repo', async () => {
      const qb = buildQueryBuilderChain({ raw: [] });
      (writeRepo.createQueryBuilder as jest.Mock).mockReturnValue(qb);

      await svc.set('k', 'v');

      expect(writeRepo.createQueryBuilder).toHaveBeenCalled();
      expect(readRepo.findOne).not.toHaveBeenCalled();
    });
  });

  describe('list()', () => {
    it('returns all settings ordered by key ascending', async () => {
      const rows: Partial<PlatformSetting>[] = [
        { key: 'aaa', value: '1' },
        { key: 'bbb', value: '2' },
      ];
      (readRepo.find as jest.Mock).mockResolvedValue(rows);

      const result = await svc.list();

      expect(readRepo.find).toHaveBeenCalledWith({ order: { key: 'ASC' } });
      expect(result).toEqual(rows);
    });

    it('uses the read replica repo, not the write repo', async () => {
      (readRepo.find as jest.Mock).mockResolvedValue([]);

      await svc.list();

      expect(readRepo.find).toHaveBeenCalledTimes(1);
      expect(writeRepo.createQueryBuilder).not.toHaveBeenCalled();
    });

    // SVC-SEC-006: secret-designated values must be masked in the list projection.
    it('masks the value when the key semantically names a credential', async () => {
      const rows: Partial<PlatformSetting>[] = [{ key: 'openai_api_key', value: 'super-secret-value' }];
      (readRepo.find as jest.Mock).mockResolvedValue(rows);

      const result = await svc.list();

      expect(result[0].value).toBe('[hidden]');
      expect(JSON.stringify(result)).not.toContain('super-secret-value');
    });

    it('masks the value when the stored value is secret-shaped even for a benign key', async () => {
      const rows: Partial<PlatformSetting>[] = [{ key: 'some_config', value: 'sk_' + 'live_abcdefghijklmnopqrstuvwxyz0123456789' }];
      (readRepo.find as jest.Mock).mockResolvedValue(rows);

      const result = await svc.list();

      expect(result[0].value).toBe('[hidden]');
      expect(JSON.stringify(result)).not.toContain('sk_' + 'live_abcdefghijklmnopqrstuvwxyz0123456789');
    });

    it('leaves non-secret values untouched (feature flags / retention ints)', async () => {
      const rows: Partial<PlatformSetting>[] = [
        { key: 'maintenance_mode', value: 'false' },
        { key: 'vertex_payload_retention_days', value: '30' },
      ];
      (readRepo.find as jest.Mock).mockResolvedValue(rows);

      const result = await svc.list();

      expect(result).toEqual(rows);
    });
  });
});
