import { ForbiddenException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AssistModeENUM, AssistOrgConfig, AssistPlatformConfig, Organization, PermissionENUM } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';
import { VaultClient } from '../../secretRefs/services/vault.client';

const MODE_RANK: Record<AssistModeENUM, number> = {
  [AssistModeENUM.DISABLED]: 0,
  [AssistModeENUM.ORG_KEY]: 1,
  [AssistModeENUM.PLATFORM_KEY]: 2,
};

@Injectable()
export class AssistConfigService {
  constructor(
    @InjectRepository(AssistPlatformConfig) private readonly platformRepo: Repository<AssistPlatformConfig>,
    @InjectRepository(AssistPlatformConfig, 'read') private readonly platformRepoRead: Repository<AssistPlatformConfig>,
    @InjectRepository(AssistOrgConfig) private readonly orgRepo: Repository<AssistOrgConfig>,
    @InjectRepository(AssistOrgConfig, 'read') private readonly orgRepoRead: Repository<AssistOrgConfig>,
    @InjectRepository(Organization, 'read') private readonly organizationRepoRead: Repository<Organization>,
    private readonly events: KFEventEmitterV2,
    private readonly vault: VaultClient,
  ) {}

  validateModeTransition(actorPermissions: PermissionENUM[], from: AssistModeENUM, to: AssistModeENUM): void {
    if (from === to) return;
    if (actorPermissions.includes(PermissionENUM.ASSIST_PLATFORM_CONFIGURE)) return;
    if (MODE_RANK[to] > MODE_RANK[from]) {
      throw new ForbiddenException(`Org admins cannot transition assistMode from ${from} to ${to}; only platform admins can.`);
    }
  }
}
