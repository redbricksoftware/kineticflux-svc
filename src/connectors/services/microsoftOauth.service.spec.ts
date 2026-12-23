import type { Redis } from 'ioredis';
import type { Repository } from 'typeorm';
import type { Connector } from '@kineticflux/shared-dto';
import type { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { MicrosoftOauthService } from './microsoftOauth.service.js';

describe('MicrosoftOauthService', () => {
  it('asks for what the components of the connector do in Teams (svc-038-04)', () => {
    const svc = new MicrosoftOauthService(undefined as unknown as Repository<Connector>, undefined as unknown as SecretRefService, undefined as unknown as KFEventEmitterV2, undefined as unknown as Redis);
    const asked = (svc as unknown as { buildScope(): string }).buildScope().split(' ');

    // send message, list teams, list channels, create channel
    expect(asked).toEqual(expect.arrayContaining(['ChannelMessage.Send', 'Team.ReadBasic.All', 'Channel.ReadBasic.All', 'Channel.Create']));
  });
});
