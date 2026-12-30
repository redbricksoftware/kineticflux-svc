import { Alert, AlertKindENUM, AlertSeverityENUM, AlertSourceENUM, User } from '@kineticflux/shared-dto';
import { DataSource, In, Repository, type Relation } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { AlertService, ALERT_DEFAULT_DEBOUNCE_MS } from './alerts.service.js';

const ORG_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const FLOW_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

function makeAlert(overrides: Partial<Alert> = {}): Alert {
  return {
    alertId: 'alert-1',
    organizationId: ORG_A,
    kind: AlertKindENUM.RUN_FAILED,
    severity: AlertSeverityENUM.ERROR,
    title: 'Flow failed',
    body: null,
    source: AlertSourceENUM.FLOW,
    sourceId: FLOW_ID,
    impact: { count: 1, runsAffected: 1, firstSeenAt: '2026-05-09T11:00:00.000Z', lastSeenAt: '2026-05-09T11:00:00.000Z' },
    ackBy: null,
    ackAt: null,
    resolvedAt: null,
    relatedAlertId: null,
    createdAt: new Date('2026-05-09T11:00:00.000Z'),
    standardFields: { modifiedByUser: null as unknown as Relation<User> },
    ...overrides,
  } as Alert;
}

// Plain jest.Mock bags so `expect(repo.x)` / `expect(events.x)` don't trip
// unbound-method; cast to the real types only at the AlertService boundary.
type AlertWriteRepoMock = {
  save: jest.Mock<Promise<Partial<Alert>>, [Partial<Alert>]>;
  create: jest.Mock;
  update: jest.Mock<Promise<unknown>, [unknown, Partial<Alert>]>;
  findOne: jest.Mock<Promise<unknown>, [unknown]>;
  find: jest.Mock<Promise<unknown[]>, [unknown]>;
};
type AlertReadRepoMock = { findOne: jest.Mock };
type AlertEventsMock = { sendMessage: jest.Mock; emit: jest.Mock };

function build() {
  const writeRepo: AlertWriteRepoMock = {
    save: jest.fn<Promise<Partial<Alert>>, [Partial<Alert>]>().mockImplementation((e: Partial<Alert>) => Promise.resolve({ ...makeAlert(), ...e, alertId: e.alertId ?? 'new-alert-id', createdAt: new Date() })),
    create: jest.fn().mockImplementation((e: Partial<Alert>) => ({ ...e })),
    update: jest.fn<Promise<unknown>, [unknown, Partial<Alert>]>().mockResolvedValue({ affected: 1 }),
    // M25: debounce/merge and recovery lookups use the writer repo (or the
    // transaction EntityManager which proxies back to writeRepo in tests).
    findOne: jest.fn<Promise<unknown>, [unknown]>().mockResolvedValue(null),
    find: jest.fn<Promise<unknown[]>, [unknown]>().mockResolvedValue([]),
  };
  const readRepo: AlertReadRepoMock = {
    findOne: jest.fn().mockResolvedValue(null),
  };
  const events: AlertEventsMock = {
    sendMessage: jest.fn().mockResolvedValue(undefined),
    emit: jest.fn().mockReturnValue(true),
  };

  // Mock DataSource: transaction() executes the callback with a mock EntityManager
  // that proxies getRepository(Alert) back to writeRepo so existing test stubs work.
  const emMock = {
    getRepository: jest.fn().mockReturnValue(writeRepo),
    query: jest.fn().mockResolvedValue([]),
  };
  const dsMock = {
    manager: emMock,
    transaction: jest.fn().mockImplementation(async (cb: (em: typeof emMock) => Promise<unknown>) => cb(emMock)),
  };

  // svc-02-F7: alertsReadRepo removed (dead dependency) — constructor now takes (writeRepo, ds, events)
  const svc = new AlertService(writeRepo as unknown as Repository<Alert>, dsMock as unknown as DataSource, events as unknown as KFEventEmitterV2);
  return { svc, writeRepo, readRepo, events, dsMock };
}

describe('AlertService.create', () => {
  describe('fresh insert (no merge candidate)', () => {
    it('inserts a new row with count=1, firstSeenAt set, emits alert.created', async () => {
      const { svc, writeRepo, events } = build();
      writeRepo.findOne.mockResolvedValueOnce(null);

      await svc.create({
        organizationId: ORG_A,
        kind: AlertKindENUM.RUN_FAILED,
        severity: AlertSeverityENUM.ERROR,
        title: 'Flow X failed',
        source: AlertSourceENUM.FLOW,
        sourceId: FLOW_ID,
        impact: { runsAffected: 1, errorType: 'TIMEOUT' },
      });

      expect(writeRepo.save).toHaveBeenCalledTimes(1);
      const saveArg = writeRepo.save.mock.calls[0][0];
      expect(saveArg.organizationId).toBe(ORG_A);
      expect(saveArg.kind).toBe(AlertKindENUM.RUN_FAILED);
      expect((saveArg.impact as Record<string, unknown>).count).toBe(1);
      expect((saveArg.impact as Record<string, unknown>).firstSeenAt).toBeDefined();

      expect(events.sendMessage).toHaveBeenCalledWith(
        'alert.created',
        expect.objectContaining({
          organizationId: ORG_A,
          kind: AlertKindENUM.RUN_FAILED,
        }),
      );
    });
  });

  describe('merge within debounce window', () => {
    it('updates existing row, increments count, emits alert.merged (NOT alert.created)', async () => {
      const { svc, writeRepo, events } = build();
      const existing = makeAlert({ alertId: 'alert-existing', impact: { count: 1, runsAffected: 1, firstSeenAt: '2026-05-09T11:00:00.000Z', lastSeenAt: '2026-05-09T11:00:00.000Z' } });
      writeRepo.findOne.mockResolvedValueOnce(existing);

      await svc.create({
        organizationId: ORG_A,
        kind: AlertKindENUM.RUN_FAILED,
        severity: AlertSeverityENUM.ERROR,
        title: 'Flow X failed (2 runs)',
        source: AlertSourceENUM.FLOW,
        sourceId: FLOW_ID,
        impact: { runsAffected: 1 },
      });

      expect(writeRepo.save).toHaveBeenCalledTimes(1);
      const saveArg = writeRepo.save.mock.calls[0][0] as Alert;
      expect(saveArg.alertId).toBe('alert-existing');
      expect(saveArg.impact.count).toBe(2);
      expect(saveArg.impact.runsAffected).toBe(2);
      expect(saveArg.title).toBe('Flow X failed (2 runs)');

      expect(events.sendMessage).toHaveBeenCalledWith('alert.merged', expect.any(Object));
      expect(events.sendMessage).not.toHaveBeenCalledWith('alert.created', expect.any(Object));
    });

    it('preserves ackAt on merge (spec §11 Q5)', async () => {
      const { svc, writeRepo } = build();
      const ackedAt = new Date('2026-05-09T11:30:00.000Z');
      const existing = makeAlert({ alertId: 'alert-acked', ackAt: ackedAt, ackBy: 'user-1' });
      writeRepo.findOne.mockResolvedValueOnce(existing);

      await svc.create({
        organizationId: ORG_A,
        kind: AlertKindENUM.RUN_FAILED,
        severity: AlertSeverityENUM.ERROR,
        title: 'Flow X failed (10 runs)',
        source: AlertSourceENUM.FLOW,
        sourceId: FLOW_ID,
      });

      const saveArg = writeRepo.save.mock.calls[0][0] as Alert;
      expect(saveArg.ackAt).toEqual(ackedAt);
      expect(saveArg.ackBy).toBe('user-1');
    });
  });

  describe('an entry that must not be lost', () => {
    const input = { organizationId: ORG_A, kind: AlertKindENUM.DLQ_DEPTH, severity: AlertSeverityENUM.ERROR, title: 'Left out', body: 'These:', source: AlertSourceENUM.FLOW, sourceId: 'trigger' };
    const bodyAfter = async (existing: string | null, entry: string): Promise<string | null | undefined> => {
      const { svc, writeRepo } = build();
      writeRepo.findOne.mockResolvedValueOnce(existing === null ? null : makeAlert({ body: existing }));
      await svc.create({ ...input, entry });
      return writeRepo.save.mock.calls[0][0].body;
    };

    it('stands below the body, and a merge keeps the ones before', async () => {
      expect(await bodyAfter(null, 'offset 1')).toBe('These:\noffset 1');
      expect(await bodyAfter('These:\noffset 1', 'offset 2')).toBe('These:\noffset 1\noffset 2');
      expect(await bodyAfter('These:\noffset 1', 'offset 1')).toBe('These:\noffset 1');
    });

    it('begins another alert when the first one is full', async () => {
      expect(await bodyAfter('x'.repeat(10_000), 'offset 2')).toBe('These:\noffset 2');
    });
  });

  describe('forceNew / debounceMs:0 bypass merge', () => {
    it('forceNew=true inserts a fresh row even when a merge candidate exists', async () => {
      const { svc, writeRepo, events } = build();
      const existing = makeAlert({ alertId: 'alert-existing' });
      // findOne is only called when not forceNew && debounceMs > 0
      writeRepo.findOne.mockResolvedValueOnce(existing);

      await svc.create({
        organizationId: ORG_A,
        kind: AlertKindENUM.RUN_FAILED,
        severity: AlertSeverityENUM.ERROR,
        title: 'Flow X failed',
        source: AlertSourceENUM.FLOW,
        sourceId: FLOW_ID,
        forceNew: true,
      });

      // forceNew skips findOne entirely, so it should NOT have been called.
      expect(writeRepo.findOne).not.toHaveBeenCalled();
      expect(events.sendMessage).toHaveBeenCalledWith('alert.created', expect.any(Object));
    });

    it('debounceMs=0 inserts a fresh row even when a merge candidate exists', async () => {
      const { svc, writeRepo, events } = build();
      writeRepo.findOne.mockResolvedValueOnce(makeAlert());

      await svc.create({
        organizationId: ORG_A,
        kind: AlertKindENUM.RUN_FAILED,
        severity: AlertSeverityENUM.ERROR,
        title: 'Flow X failed',
        source: AlertSourceENUM.FLOW,
        sourceId: FLOW_ID,
        debounceMs: 0,
      });

      expect(writeRepo.findOne).not.toHaveBeenCalled();
      expect(events.sendMessage).toHaveBeenCalledWith('alert.created', expect.any(Object));
    });
  });

  describe('recovery linking', () => {
    it('recovery path runs inside ds.transaction with pessimistic_write lock on incident lookup (svc-02-F4)', async () => {
      // The entire recovery path (findOpenIncidents + insertRecovery +
      // resolveIncident) must run in a single ds.transaction() call with a
      // pessimistic_write lock on the incident lookup so that concurrent
      // recoveries serialize and only one can resolve the same incident.
      const { svc, writeRepo, dsMock } = build();
      const incident = makeAlert({ alertId: 'incident-tx', kind: AlertKindENUM.RUN_FAILED });
      writeRepo.find.mockResolvedValueOnce([incident]);

      await svc.create({
        organizationId: ORG_A,
        kind: AlertKindENUM.RUN_RECOVERED,
        severity: AlertSeverityENUM.SUCCESS,
        title: 'Flow X recovered',
        source: AlertSourceENUM.FLOW,
        sourceId: FLOW_ID,
        recoversKind: AlertKindENUM.RUN_FAILED,
      });

      // ds.transaction must be called once for the recovery path
      expect(dsMock.transaction).toHaveBeenCalledTimes(1);
      // The incident lookup uses em.getRepository(Alert).find with the lock
      const findCallArg = writeRepo.find.mock.calls[0][0] as { lock: { mode: string } };
      expect(findCallArg.lock).toEqual({ mode: 'pessimistic_write' });
    });

    it('recovery path: no-incident case still uses ds.transaction (returns null inside tx)', async () => {
      // Even when no incident is found, the transaction was still opened (the
      // null short-circuit happens inside the tx callback).
      const { svc, writeRepo, dsMock } = build();
      writeRepo.find.mockResolvedValueOnce([]);

      const result = await svc.create({
        organizationId: ORG_A,
        kind: AlertKindENUM.RUN_RECOVERED,
        severity: AlertSeverityENUM.SUCCESS,
        title: 'Flow X recovered',
        source: AlertSourceENUM.FLOW,
        sourceId: FLOW_ID,
        recoversKind: AlertKindENUM.RUN_FAILED,
      });

      expect(result).toBeNull();
      expect(dsMock.transaction).toHaveBeenCalledTimes(1);
    });

    it('with matching unresolved incident: inserts recovery with relatedAlertId, sets incident.resolvedAt, emits both events', async () => {
      const { svc, writeRepo, events } = build();
      const incident = makeAlert({ alertId: 'incident-1', kind: AlertKindENUM.RUN_FAILED });
      writeRepo.find.mockResolvedValueOnce([incident]);

      await svc.create({
        organizationId: ORG_A,
        kind: AlertKindENUM.RUN_RECOVERED,
        severity: AlertSeverityENUM.SUCCESS,
        title: 'Flow X recovered',
        source: AlertSourceENUM.FLOW,
        sourceId: FLOW_ID,
        recoversKind: AlertKindENUM.RUN_FAILED,
        forceNew: true,
        debounceMs: 0,
      });

      expect(writeRepo.save).toHaveBeenCalledTimes(1);
      const recoveryArg = writeRepo.save.mock.calls[0][0];
      expect(recoveryArg.relatedAlertId).toBe('incident-1');

      const [updateCriteria, updatePatch] = writeRepo.update.mock.calls[0];
      expect(updateCriteria).toEqual({ alertId: In(['incident-1']), organizationId: ORG_A });
      expect(updatePatch.resolvedAt).toBeInstanceOf(Date);

      expect(events.sendMessage).toHaveBeenCalledWith('alert.created', expect.objectContaining({ relatedAlertId: 'incident-1' }));
      expect(events.sendMessage).toHaveBeenCalledWith('alert.resolved', expect.objectContaining({ alertId: 'incident-1', via: 'RECOVERY' }));
    });

    it('with NO matching incident: skips insert, returns null, no events emitted (spec §11 Q4)', async () => {
      const { svc, writeRepo, events } = build();
      writeRepo.find.mockResolvedValueOnce([]);

      const result = await svc.create({
        organizationId: ORG_A,
        kind: AlertKindENUM.RUN_RECOVERED,
        severity: AlertSeverityENUM.SUCCESS,
        title: 'Flow X recovered',
        source: AlertSourceENUM.FLOW,
        sourceId: FLOW_ID,
        recoversKind: AlertKindENUM.RUN_FAILED,
      });

      expect(result).toBeNull();
      // save/update are NOT called (incident lookup returned null)
      expect(writeRepo.save).not.toHaveBeenCalled();
      expect(writeRepo.update).not.toHaveBeenCalled();
      expect(events.sendMessage).not.toHaveBeenCalled();
      // But the transaction WAS still opened (null short-circuit is inside the tx)
      // — covered by the dedicated svc-02-F4 test above
    });

    it('with multiple matching incidents: links to the most recent (DESC order)', async () => {
      const { svc, writeRepo } = build();
      const newer = makeAlert({ alertId: 'incident-newer', createdAt: new Date('2026-05-09T11:30:00.000Z') });
      writeRepo.find.mockResolvedValueOnce([newer]);

      await svc.create({
        organizationId: ORG_A,
        kind: AlertKindENUM.RUN_RECOVERED,
        severity: AlertSeverityENUM.SUCCESS,
        title: 'Flow X recovered',
        source: AlertSourceENUM.FLOW,
        sourceId: FLOW_ID,
        recoversKind: AlertKindENUM.RUN_FAILED,
      });

      // The repo's find uses ORDER BY createdAt DESC — verified by inspection of
      // findOpenIncidents; here we verify the link uses the returned incident.
      const recoveryArg = writeRepo.save.mock.calls[0][0];
      expect(recoveryArg.relatedAlertId).toBe('incident-newer');
      const findCall = writeRepo.find.mock.calls[0][0] as { order: { createdAt: 'ASC' | 'DESC' } };
      expect(findCall.order.createdAt).toBe('DESC');
    });

    it('org-scoping: recovery in org A never resolves an incident in org B', async () => {
      const { svc, writeRepo } = build();
      writeRepo.find.mockResolvedValueOnce([]);

      await svc.create({
        organizationId: ORG_A,
        kind: AlertKindENUM.RUN_RECOVERED,
        severity: AlertSeverityENUM.SUCCESS,
        title: 'Flow X recovered',
        source: AlertSourceENUM.FLOW,
        sourceId: FLOW_ID,
        recoversKind: AlertKindENUM.RUN_FAILED,
      });

      const findCall = writeRepo.find.mock.calls[0][0] as { where: { organizationId: string } };
      expect(findCall.where.organizationId).toBe(ORG_A);
      expect(findCall.where.organizationId).not.toBe(ORG_B);
    });
  });

  describe('debounce window', () => {
    it('uses ALERT_DEFAULT_DEBOUNCE_MS by default', async () => {
      const { svc, writeRepo } = build();
      writeRepo.findOne.mockResolvedValueOnce(null);

      const now = Date.now();
      await svc.create({
        organizationId: ORG_A,
        kind: AlertKindENUM.RUN_FAILED,
        severity: AlertSeverityENUM.ERROR,
        title: 'Flow X failed',
        source: AlertSourceENUM.FLOW,
        sourceId: FLOW_ID,
      });

      const findCall = writeRepo.findOne.mock.calls[0][0] as { where: { createdAt: { _value: Date } } };
      // The MoreThan operator wraps the Date; check it's roughly 5min ago.
      const arg = findCall.where.createdAt;
      const sinceMs = arg._value.getTime();
      expect(now - sinceMs).toBeGreaterThanOrEqual(ALERT_DEFAULT_DEBOUNCE_MS - 100);
      expect(now - sinceMs).toBeLessThanOrEqual(ALERT_DEFAULT_DEBOUNCE_MS + 100);
    });
  });

  describe('race-safe merge: SELECT FOR UPDATE via transaction', () => {
    it('wraps the merge candidate lookup in a transaction (M25 race-fix)', async () => {
      // The non-recovery, non-forceNew path must run inside ds.transaction()
      // so concurrent creates serialize on the row lock and never produce a
      // duplicate alert inside the debounce window.
      const { svc, writeRepo, dsMock } = build();
      writeRepo.findOne.mockResolvedValueOnce(null);

      await svc.create({
        organizationId: ORG_A,
        kind: AlertKindENUM.RUN_FAILED,
        severity: AlertSeverityENUM.ERROR,
        title: 'Flow X failed',
        source: AlertSourceENUM.FLOW,
        sourceId: FLOW_ID,
      });

      // ds.transaction must have been called once
      expect(dsMock.transaction).toHaveBeenCalledTimes(1);
    });

    it('does NOT use ds.transaction for the forceNew path (no merge candidate possible)', async () => {
      const { svc, dsMock } = build();

      await svc.create({
        organizationId: ORG_A,
        kind: AlertKindENUM.RUN_FAILED,
        severity: AlertSeverityENUM.ERROR,
        title: 'Flow X failed',
        source: AlertSourceENUM.FLOW,
        sourceId: FLOW_ID,
        forceNew: true,
      });

      // forceNew bypasses the transaction; ds.transaction is NOT called
      expect(dsMock.transaction).not.toHaveBeenCalled();
    });

    it('second concurrent create merges rather than duplicates when first has inserted', async () => {
      // Simulate the "second concurrent call sees the first's row" scenario:
      // the EntityManager's findOne returns an existing row (as it would after the
      // serialized first transaction commits), so the second call merges instead of
      // inserting fresh.
      const { svc, writeRepo, events } = build();
      const existing = makeAlert({ alertId: 'alert-from-first-call', impact: { count: 1, runsAffected: 1, firstSeenAt: '2026-05-09T11:00:00.000Z', lastSeenAt: '2026-05-09T11:00:00.000Z' } });
      // Second concurrent call: findOne now returns the row inserted by the first
      writeRepo.findOne.mockResolvedValueOnce(existing);

      await svc.create({
        organizationId: ORG_A,
        kind: AlertKindENUM.RUN_FAILED,
        severity: AlertSeverityENUM.ERROR,
        title: 'Flow X failed (2)',
        source: AlertSourceENUM.FLOW,
        sourceId: FLOW_ID,
      });

      // Merged, not fresh insert
      expect(events.sendMessage).toHaveBeenCalledWith('alert.merged', expect.any(Object));
      expect(events.sendMessage).not.toHaveBeenCalledWith('alert.created', expect.any(Object));
      const saveArg = writeRepo.save.mock.calls[0][0] as Alert;
      expect(saveArg.alertId).toBe('alert-from-first-call');
    });
  });
});
