// svc/src/platform/cost-usage-rollup/probes/tokenSvcSpend.probe.ts
import { Injectable, Logger } from '@nestjs/common';
import type { CrossOrgCostRowDTO } from '@kineticflux/shared-dto/cost/platformCostUsage.dto';
import { TokenSvcClientService } from '../../../token-svc/services/token-svc-client.service.js';

// Hard cap on pages fetched per probe invocation to prevent an unbounded loop
// if token-svc ever returns a perpetually non-null nextCursor. At 100 rows/page
// this covers 10 000 orgs — more than enough for any foreseeable deployment.
const MAX_PAGES = 100;

@Injectable()
export class TokenSvcSpendProbe {
  private readonly logger = new Logger(TokenSvcSpendProbe.name);

  constructor(private readonly client: TokenSvcClientService) {}

  /**
   * Fetches ALL cross-org cost rows by following the nextCursor chain until
   * exhausted or MAX_PAGES is reached (svc-24-F2).
   *
   * Previously only the first page was read, silently dropping orgs whose rows
   * fell beyond the default page size — understating platform-wide total spend
   * and producing an incorrect top-spenders list.
   */
  async probe(): Promise<CrossOrgCostRowDTO[]> {
    const allItems: CrossOrgCostRowDTO[] = [];
    let cursor: string | undefined;
    let pages = 0;

    do {
      const res = await this.client.adminGetCrossOrgCostSummary(undefined, cursor);
      allItems.push(...res.items);
      cursor = res.nextCursor ?? undefined;
      pages++;

      if (pages >= MAX_PAGES && cursor) {
        this.logger.warn(`tokenSvcSpend probe hit MAX_PAGES (${MAX_PAGES}) — cross-org spend summary may be truncated`);
        break;
      }
    } while (cursor);

    return allItems;
  }
}
