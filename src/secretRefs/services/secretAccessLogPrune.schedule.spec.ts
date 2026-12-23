import { SecretAccessLogPruneSchedule, secretAuditRetentionDays } from './secretAccessLogPrune.schedule.js';
import type { SecretAccessLogService } from './secretAccessLog.service.js';

// Number('') is 0: a blank value deleted the audit log of all organizations.
describe('SECRET_AUDIT_RETENTION_DAYS (svc-102-02)', () => {
  const before = process.env.SECRET_AUDIT_RETENTION_DAYS;
  afterEach(() => {
    if (before === undefined) delete process.env.SECRET_AUDIT_RETENTION_DAYS;
    else process.env.SECRET_AUDIT_RETENTION_DAYS = before;
  });

  it.each(['', '  ', '0', '-1', '1 year', '30.9', '36501', '1e9'])('refuses to start with %j', (value) => {
    process.env.SECRET_AUDIT_RETENTION_DAYS = value;
    expect(() => secretAuditRetentionDays()).toThrow('SECRET_AUDIT_RETENTION_DAYS');
  });

  it('is a year when it is not set', () => {
    delete process.env.SECRET_AUDIT_RETENTION_DAYS;
    expect(secretAuditRetentionDays()).toBe(365);
    process.env.SECRET_AUDIT_RETENTION_DAYS = '30';
    expect(secretAuditRetentionDays()).toBe(30);
    process.env.SECRET_AUDIT_RETENTION_DAYS = '36500';
    expect(secretAuditRetentionDays()).toBe(36_500);
  });
});

describe('SecretAccessLogPruneSchedule', () => {
  it('calls service.pruneOlderThan with the configured retention days', async () => {
    const svc = { pruneOlderThan: jest.fn().mockResolvedValue(7) };
    const schedule = new SecretAccessLogPruneSchedule(svc as unknown as SecretAccessLogService, 365);
    await schedule.prune();
    expect(svc.pruneOlderThan).toHaveBeenCalledWith(365);
  });

  it('honors a different retention env value', async () => {
    const svc = { pruneOlderThan: jest.fn().mockResolvedValue(0) };
    const schedule = new SecretAccessLogPruneSchedule(svc as unknown as SecretAccessLogService, 30);
    await schedule.prune();
    expect(svc.pruneOlderThan).toHaveBeenCalledWith(30);
  });
});
