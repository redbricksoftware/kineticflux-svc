import { Test } from '@nestjs/testing';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard';
import { PlatformEventLogController } from './platformEventLog.controller';
import { PlatformEventLogService } from '../services/platformEventLog.service';
import { PlatformEventLogStream } from '../services/platformEventLogStream';

describe('PlatformEventLogController', () => {
  let ctrl: PlatformEventLogController;
  let svc: { listEvents: jest.Mock };
  let stream: { subscribe: jest.Mock };

  beforeEach(async () => {
    svc = { listEvents: jest.fn().mockResolvedValue({ items: [], nextCursor: null }) };
    stream = { subscribe: jest.fn() };

    const mod = await Test.createTestingModule({
      controllers: [PlatformEventLogController],
      providers: [
        { provide: PlatformEventLogService, useValue: svc },
        { provide: PlatformEventLogStream, useValue: stream },
      ],
    })
      .overrideGuard(AccessTokenGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard).useValue({ canActivate: () => true })
      .overrideGuard(PlatformAdminGuard).useValue({ canActivate: () => true })
      .compile();

    ctrl = mod.get(PlatformEventLogController);
  });

  it('list passes filters through to service', async () => {
    await ctrl.list({ limit: 10, eventName: 'run.*', organizationId: 'oid' } as any);
    expect(svc.listEvents).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 10, eventName: 'run.*', organizationId: 'oid' }),
      expect.any(Date),
    );
  });

  it('list passes limit as number even when received as string', async () => {
    await ctrl.list({ limit: '5' } as any);
    expect(svc.listEvents).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 5 }),
      expect.any(Date),
    );
  });

  it('list passes undefined limit when not provided', async () => {
    await ctrl.list({} as any);
    expect(svc.listEvents).toHaveBeenCalledWith(
      expect.objectContaining({ limit: undefined }),
      expect.any(Date),
    );
  });
});
