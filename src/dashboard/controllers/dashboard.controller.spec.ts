import { Test, TestingModule } from '@nestjs/testing';
import { TimeRangeENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { DashboardAlertsService } from '../services/dashboardAlerts.service.js';
import { DashboardConnectorHealthService } from '../services/dashboardConnectorHealth.service.js';
import { DashboardConnectorStatusService } from '../services/dashboardConnectorStatus.service.js';
import { DashboardHeatmapService } from '../services/dashboardHeatmap.service.js';
import { DashboardKpisService } from '../services/dashboardKpis.service.js';
import { DashboardThroughputService } from '../services/dashboardThroughput.service.js';
import { DashboardTopFlowsService } from '../services/dashboardTopFlows.service.js';
import { DashboardController } from './dashboard.controller.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

describe('DashboardController', () => {
  let controller: DashboardController;
  const kpis = { get: jest.fn() };
  const throughput = { get: jest.fn() };
  const health = { get: jest.fn() };
  const status = { get: jest.fn() };
  const alerts = { get: jest.fn() };
  const topFlows = { get: jest.fn() };
  const heatmap = { get: jest.fn() };

  beforeEach(async () => {
    [kpis, throughput, health, status, alerts, topFlows, heatmap].forEach((m) => Object.values(m).forEach((fn) => (fn as jest.Mock).mockReset()));
    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [DashboardController],
      providers: [
        { provide: DashboardKpisService, useValue: kpis },
        { provide: DashboardThroughputService, useValue: throughput },
        { provide: DashboardConnectorHealthService, useValue: health },
        { provide: DashboardConnectorStatusService, useValue: status },
        { provide: DashboardAlertsService, useValue: alerts },
        { provide: DashboardTopFlowsService, useValue: topFlows },
        { provide: DashboardHeatmapService, useValue: heatmap },
      ],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .compile();
    controller = moduleRef.get(DashboardController);
  });

  it('GET /kpis defaults range to LAST_24H', async () => {
    kpis.get.mockResolvedValueOnce({ generatedAt: '' });
    await controller.getKpis(ORG, {});
    expect(kpis.get).toHaveBeenCalledWith(ORG, TimeRangeENUM.LAST_24H);
  });

  it('GET /kpis honors range query', async () => {
    kpis.get.mockResolvedValueOnce({});
    await controller.getKpis(ORG, { range: TimeRangeENUM.LAST_7D });
    expect(kpis.get).toHaveBeenCalledWith(ORG, TimeRangeENUM.LAST_7D);
  });

  it('GET /throughput delegates to throughput service', async () => {
    throughput.get.mockResolvedValueOnce({});
    await controller.getThroughput(ORG, { range: TimeRangeENUM.LAST_1H });
    expect(throughput.get).toHaveBeenCalledWith(ORG, TimeRangeENUM.LAST_1H);
  });

  it('GET /connector-health delegates', async () => {
    health.get.mockResolvedValueOnce({});
    await controller.getConnectorHealth(ORG, {});
    expect(health.get).toHaveBeenCalledWith(ORG, TimeRangeENUM.LAST_24H);
  });

  it('GET /connector-status delegates', async () => {
    status.get.mockResolvedValueOnce([] as never);
    await controller.getConnectorStatus(ORG, { range: TimeRangeENUM.LAST_30D });
    expect(status.get).toHaveBeenCalledWith(ORG, TimeRangeENUM.LAST_30D);
  });

  it('GET /alerts ignores range and calls alerts service', async () => {
    alerts.get.mockResolvedValueOnce([] as never);
    await controller.getAlerts(ORG);
    expect(alerts.get).toHaveBeenCalledWith(ORG);
  });

  it('GET /top-flows defaults limit to 10', async () => {
    topFlows.get.mockResolvedValueOnce([] as never);
    await controller.getTopFlows(ORG, {});
    expect(topFlows.get).toHaveBeenCalledWith(ORG, TimeRangeENUM.LAST_24H, 10);
  });

  it('GET /top-flows honors limit', async () => {
    topFlows.get.mockResolvedValueOnce([] as never);
    await controller.getTopFlows(ORG, { range: TimeRangeENUM.LAST_7D, limit: 25 });
    expect(topFlows.get).toHaveBeenCalledWith(ORG, TimeRangeENUM.LAST_7D, 25);
  });

  it('GET /heatmap calls heatmap service with org only (range ignored)', async () => {
    heatmap.get.mockResolvedValueOnce({ flowIds: [], flowNames: {}, cells: [] });
    await controller.getHeatmap(ORG);
    expect(heatmap.get).toHaveBeenCalledWith(ORG);
  });
});
