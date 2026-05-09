import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import type { RequestUser } from '../../auth/decorators/user.decorator';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { AlertsAckService } from '../services/alertsAck.service';
import { AlertsQueryService } from '../services/alertsQuery.service';
import { AlertsController } from './alerts.controller';

const ORG_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const ALERT_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const USER: RequestUser = { sub: 'uuuuuuuu-uuuu-uuuu-uuuu-uuuuuuuuuuuu', username: 'u', tokenVersion: 0, userPermissions: [] };

describe('AlertsController', () => {
  let controller: AlertsController;
  const query = { list: jest.fn(), get: jest.fn() };
  const ack = { ack: jest.fn(), clear: jest.fn() };

  beforeEach(async () => {
    query.list.mockReset();
    query.get.mockReset();
    ack.ack.mockReset();
    ack.clear.mockReset();

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [AlertsController],
      providers: [
        { provide: AlertsQueryService, useValue: query },
        { provide: AlertsAckService, useValue: ack },
      ],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = moduleRef.get(AlertsController);
  });

  it('GET / delegates to AlertsQueryService.list with the parsed query', async () => {
    query.list.mockResolvedValueOnce([]);
    await controller.list(ORG_A, { ackOnly: 'all', resolved: 'all' });
    expect(query.list).toHaveBeenCalledWith(ORG_A, { ackOnly: 'all', resolved: 'all' });
  });

  it('GET /:alertId delegates to AlertsQueryService.get', async () => {
    const dto = { alertId: ALERT_ID } as never;
    query.get.mockResolvedValueOnce(dto);
    const out = await controller.get(ORG_A, ALERT_ID);
    expect(query.get).toHaveBeenCalledWith(ORG_A, ALERT_ID);
    expect(out).toBe(dto);
  });

  it('GET /:alertId surfaces NotFoundException for cross-org (404 not 403)', async () => {
    query.get.mockRejectedValueOnce(new NotFoundException('Alert not found'));
    await expect(controller.get(ORG_A, ALERT_ID)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('POST /:alertId/ack delegates to AlertsAckService.ack with actor sub', async () => {
    const dto = { alertId: ALERT_ID } as never;
    ack.ack.mockResolvedValueOnce(dto);
    const out = await controller.ackAlert(ORG_A, ALERT_ID, {}, USER);
    expect(ack.ack).toHaveBeenCalledWith(ORG_A, ALERT_ID, USER.sub);
    expect(out).toBe(dto);
  });

  it('DELETE /:alertId delegates to AlertsAckService.clear with actor sub', async () => {
    ack.clear.mockResolvedValueOnce(undefined);
    await controller.deleteAlert(ORG_A, ALERT_ID, USER);
    expect(ack.clear).toHaveBeenCalledWith(ORG_A, ALERT_ID, USER.sub);
  });
});
