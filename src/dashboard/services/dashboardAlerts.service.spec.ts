import { AlertKindENUM, AlertSeverityENUM, AlertSourceENUM } from '@kineticflux/shared-dto';
import type { AlertRowDTO } from '@kineticflux/shared-dto';
import type { ListAlertsQueryDTO } from '../../alerts/dto/listAlerts.dto.js';
import type { AlertsQueryService } from '../../alerts/services/alertsQuery.service.js';
import { DashboardAlertsService } from './dashboardAlerts.service.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

function makeAlertRow(overrides: Partial<AlertRowDTO> = {}): AlertRowDTO {
  return {
    alertId: 'alert-1',
    organizationId: ORG,
    kind: AlertKindENUM.RUN_FAILED,
    severity: AlertSeverityENUM.ERROR,
    title: 'Flow failed',
    body: null,
    source: AlertSourceENUM.RUN,
    sourceId: 'run-uuid',
    impact: { count: 1 },
    ackedAt: null,
    ackedByUserId: null,
    resolvedAt: null,
    relatedAlertId: null,
    createdAt: '2026-05-09T11:00:00.000Z',
    ageMs: 60000,
    ...overrides,
  };
}

describe('DashboardAlertsService', () => {
  function build(rows: AlertRowDTO[]) {
    const alertsQuery = { list: jest.fn<Promise<AlertRowDTO[]>, [string, ListAlertsQueryDTO]>().mockResolvedValue(rows) };
    const svc = new DashboardAlertsService(alertsQuery as unknown as AlertsQueryService);
    return { svc, alertsQuery };
  }

  it('queries the last hour with ackOnly=all and resolved=all, limited to 10', async () => {
    const { svc, alertsQuery } = build([]);
    await svc.get(ORG);
    const [orgArg, q] = alertsQuery.list.mock.calls[0];
    expect(orgArg).toBe(ORG);
    expect(q.ackOnly).toBe('all');
    expect(q.resolved).toBe('all');
    expect(q.limit).toBe(10);
    // since should be roughly 1h ago
    const sinceMs = new Date(q.since!).getTime();
    expect(Date.now() - sinceMs).toBeGreaterThanOrEqual(60 * 60 * 1000 - 5_000);
    expect(Date.now() - sinceMs).toBeLessThanOrEqual(60 * 60 * 1000 + 5_000);
  });

  it('maps RUN-source alerts so sourceRunId is populated', async () => {
    const { svc } = build([makeAlertRow({ source: AlertSourceENUM.RUN, sourceId: 'run-xyz' })]);
    const out = await svc.get(ORG);
    expect(out[0]).toEqual({
      alertId: 'alert-1',
      severity: AlertSeverityENUM.ERROR,
      title: 'Flow failed',
      ageMs: 60000,
      sourceRunId: 'run-xyz',
    });
  });

  it('maps non-RUN-source alerts so sourceRunId is null', async () => {
    const { svc } = build([makeAlertRow({ source: AlertSourceENUM.FLOW, sourceId: 'flow-xyz' })]);
    const out = await svc.get(ORG);
    expect(out[0].sourceRunId).toBeNull();
  });

  it('returns empty array when no alerts', async () => {
    const { svc } = build([]);
    const out = await svc.get(ORG);
    expect(out).toEqual([]);
  });
});
