import { Injectable } from '@nestjs/common';
import { AlertSourceENUM, DashboardAlertDTO } from '@kineticflux/shared-dto';
import type { AlertRowDTO } from '@kineticflux/shared-dto';
import { AlertsQueryService } from '../../alerts/services/alertsQuery.service.js';

const DASHBOARD_WINDOW_MS = 60 * 60 * 1000; // last 1h, per spec §5.A widget 5
const DASHBOARD_LIMIT = 10;

/**
 * Recent-alerts widget data for the dashboard.
 *
 * Per spec §11 Q1 (resolved by Alert P1 having shipped): we read directly
 * from the `Alert` entity via `AlertsQueryService` rather than synthesising
 * alerts from terminal flow_runs. The widget gets a thin DashboardAlertDTO
 * (alertId, severity, title, ageMs, sourceRunId?) — the fuller AlertRowDTO
 * stays available on the dedicated /alerts surface.
 */
@Injectable()
export class DashboardAlertsService {
  constructor(private readonly alertsQuery: AlertsQueryService) {}

  async get(organizationId: string): Promise<DashboardAlertDTO[]> {
    const since = new Date(Date.now() - DASHBOARD_WINDOW_MS);
    const rows = await this.alertsQuery.list(organizationId, {
      since: since.toISOString(),
      ackOnly: 'all',
      resolved: 'all',
      limit: DASHBOARD_LIMIT,
    });
    return rows.map((r) => this.toDashboardAlert(r));
  }

  private toDashboardAlert(row: AlertRowDTO): DashboardAlertDTO {
    return {
      alertId: row.alertId,
      severity: row.severity,
      title: row.title,
      ageMs: row.ageMs,
      sourceRunId: row.source === AlertSourceENUM.RUN ? row.sourceId : null,
    };
  }
}
