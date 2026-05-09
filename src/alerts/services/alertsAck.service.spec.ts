import { NotFoundException } from '@nestjs/common';
import { Alert, AlertKindENUM, AlertSeverityENUM, AlertSourceENUM } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';
import { AlertsAckService } from './alertsAck.service';

const ORG_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const USER = 'uuuuuuuu-uuuu-uuuu-uuuu-uuuuuuuuuuuu';
const ALERT_ID = 'alert-1';

function makeAlert(overrides: Partial<Alert> = {}): Alert {
  return {
    alertId: ALERT_ID,
    organizationId: ORG_A,
    kind: AlertKindENUM.RUN_FAILED,
    severity: AlertSeverityENUM.ERROR,
    title: 'Flow failed',
    body: null,
    source: AlertSourceENUM.FLOW,
    sourceId: 'flow-1',
    impact: { count: 1 },
    ackBy: null,
    ackAt: null,
    resolvedAt: null,
    relatedAlertId: null,
    createdAt: new Date('2026-05-09T11:00:00.000Z'),
    standardFields: {} as never,
    ...overrides,
  } as Alert;
}

function build() {
  const repo = {
    findOne: jest.fn(),
    save: jest.fn().mockImplementation(async (e: Alert) => e),
    remove: jest.fn().mockResolvedValue(undefined),
  };
  const events: jest.Mocked<KFEventEmitterV2> = {
    sendMessage: jest.fn().mockResolvedValue(undefined),
    emit: jest.fn().mockReturnValue(true),
  };
  const query = {
    toDTO: jest.fn((r: Alert) => ({ alertId: r.alertId, organizationId: r.organizationId, ackedAt: r.ackAt?.toISOString?.() ?? null }) as never),
  };
  const svc = new AlertsAckService(repo as never, events, query as never);
  return { svc, repo, events, query };
}

describe('AlertsAckService.ack', () => {
  it('sets ackAt + ackBy and emits alert.acked', async () => {
    const { svc, repo, events } = build();
    repo.findOne.mockResolvedValueOnce(makeAlert());
    await svc.ack(ORG_A, ALERT_ID, USER);
    expect(repo.save).toHaveBeenCalledTimes(1);
    const saved = repo.save.mock.calls[0][0] as Alert;
    expect(saved.ackBy).toBe(USER);
    expect(saved.ackAt).toBeInstanceOf(Date);
    expect(events.sendMessage).toHaveBeenCalledWith('alert.acked', expect.objectContaining({ alertId: ALERT_ID, ackBy: USER }));
  });

  it('is idempotent — already-acked alert does not re-save or re-emit', async () => {
    const { svc, repo, events } = build();
    repo.findOne.mockResolvedValueOnce(makeAlert({ ackAt: new Date(), ackBy: 'someone-else' }));
    await svc.ack(ORG_A, ALERT_ID, USER);
    expect(repo.save).not.toHaveBeenCalled();
    expect(events.sendMessage).not.toHaveBeenCalled();
  });

  it('throws NotFoundException when alert not in org (cross-org leak guard)', async () => {
    const { svc, repo, events } = build();
    repo.findOne.mockResolvedValueOnce(null);
    await expect(svc.ack(ORG_B, ALERT_ID, USER)).rejects.toBeInstanceOf(NotFoundException);
    expect(events.sendMessage).not.toHaveBeenCalled();
  });
});

describe('AlertsAckService.clear', () => {
  it('hard-deletes the row and emits alert.deleted', async () => {
    const { svc, repo, events } = build();
    repo.findOne.mockResolvedValueOnce(makeAlert());
    await svc.clear(ORG_A, ALERT_ID, USER);
    expect(repo.remove).toHaveBeenCalled();
    expect(events.sendMessage).toHaveBeenCalledWith('alert.deleted', expect.objectContaining({ alertId: ALERT_ID, organizationId: ORG_A, actorUserId: USER }));
  });

  it('throws NotFoundException when alert not in org', async () => {
    const { svc, repo } = build();
    repo.findOne.mockResolvedValueOnce(null);
    await expect(svc.clear(ORG_B, ALERT_ID, USER)).rejects.toBeInstanceOf(NotFoundException);
  });
});
