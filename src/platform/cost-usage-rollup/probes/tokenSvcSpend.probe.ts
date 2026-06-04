// svc/src/platform/cost-usage-rollup/probes/tokenSvcSpend.probe.ts
import { Injectable } from '@nestjs/common';
import type { CrossOrgCostRowDTO } from '@kineticflux/shared-dto/cost/platformCostUsage.dto';
import { TokenSvcClientService } from '../../../token-svc/services/token-svc-client.service.js';

@Injectable()
export class TokenSvcSpendProbe {
  constructor(private readonly client: TokenSvcClientService) {}

  async probe(): Promise<CrossOrgCostRowDTO[]> {
    const res = await this.client.adminGetCrossOrgCostSummary();
    // shared-dto: CrossOrgCostSummaryDTO.rows was renamed to .items (now cursor-paginated).
    // This probe reads the first page only; the rollup-backed summary is bounded per call.
    return res.items;
  }
}
