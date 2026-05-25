// svc/src/platform/cost-usage-rollup/probes/tokenSvcSpend.probe.ts
import { Injectable } from '@nestjs/common';
import type { CrossOrgCostRowDTO } from '@kineticflux/shared-dto/dist/cost/platformCostUsage.dto';
import { TokenSvcClientService } from '../../../token-svc/services/token-svc-client.service';

@Injectable()
export class TokenSvcSpendProbe {
  constructor(private readonly client: TokenSvcClientService) {}

  async probe(): Promise<CrossOrgCostRowDTO[]> {
    const res = await this.client.adminGetCrossOrgCostSummary();
    return res.rows;
  }
}
