import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Template, TemplateRating, TemplateReviewStatusENUM, TemplateScopeENUM, TemplateStatusENUM } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { TEMPLATE_RATED } from '../events/template.events.js';
import type { TemplateCaller } from './template.service.js';

/**
 * Thumbs-up rating on a LIVE community template (community-templates Task 8,
 * spec §6): row existence = 👍, delete = retract — no "count" of anything the
 * caller can directly manipulate beyond their own single row.
 *
 * `template_ratings` has no `organizationId` column by design (ratings are
 * per-user, cross-org — see the `TemplateRating` entity doc), so it is not
 * (and must not be added to) `MissingOrgFilterGuard`'s `TENANT_SCOPED_TABLES`
 * list; no `@cross-org` marker is needed on these queries.
 */
@Injectable()
export class TemplateRatingService {
  constructor(
    @InjectRepository(Template, 'read')
    private readonly templateRead: Repository<Template>,
    @InjectRepository(TemplateRating)
    private readonly ratingWrite: Repository<TemplateRating>,
    private readonly events: KFEventEmitterV2,
  ) {}

  /**
   * Idempotent PUT — inserts the caller's thumbs-up row via `ON CONFLICT DO
   * NOTHING` against `uq_template_ratings_user`. Emits `template.rated` only
   * when a row was ACTUALLY inserted (a repeat call is a silent no-op, no
   * duplicate event — spec §6).
   */
  async rate(orgId: string, caller: TemplateCaller, templateId: string): Promise<void> {
    this.assertMembership(orgId, caller);
    await this.assertLiveCommunityTemplate(templateId);

    const res = await this.ratingWrite.createQueryBuilder().insert().into(TemplateRating).values({ templateId, userId: caller.userId }).orIgnore().execute();

    if (res.identifiers.length > 0 && res.identifiers[0] != null) {
      await this.events.sendMessage(TEMPLATE_RATED, { templateId, organizationId: orgId, userId: caller.userId });
    }
  }

  /**
   * Retract — deletes the caller's own rating row, if any. Idempotent (no-op
   * if the caller never rated it); no event is emitted either way. Unlike
   * `rate`/`report`, this does NOT gate on the template's current
   * review/live status — a caller must always be able to retract their own
   * thumbs-up (e.g. after the template was suspended), so only the org
   * membership gate applies here.
   */
  async unrate(orgId: string, caller: TemplateCaller, templateId: string): Promise<void> {
    this.assertMembership(orgId, caller);
    await this.ratingWrite.delete({ templateId, userId: caller.userId });
  }

  /**
   * Gate for these `@NoPermissionCheck()` routes — any org member may
   * rate/unrate (mirrors `CommunityTemplateService`'s private
   * `assertMembership`; duplicated rather than coupling two independent
   * services to a third shared helper — same call this codebase already
   * makes for `loadCategories`/`_validateAndLoadCategories`).
   */
  private assertMembership(orgId: string, caller: TemplateCaller): void {
    if (!caller.membershipOrgIds.includes(orgId)) {
      throw new ForbiddenException('Caller is not a member of this organization');
    }
  }

  /**
   * 404s unless `templateId` is a LIVE, ACTIVE, COMMUNITY-scope row — a
   * pending/rejected/suspended/archived/platform/org template cannot be
   * rated. Cross-org by design (any member of the caller's org may rate any
   * other org's published template), so this read carries a `@cross-org`
   * marker for the audit trail even though `templates` is exempt from
   * `MissingOrgFilterGuard`'s `TENANT_SCOPED_TABLES` list.
   */
  private async assertLiveCommunityTemplate(templateId: string): Promise<void> {
    const template = await this.templateRead.findOne({
      where: { templateId, scope: TemplateScopeENUM.COMMUNITY, status: TemplateStatusENUM.ACTIVE, reviewStatus: TemplateReviewStatusENUM.LIVE },
      comment: '@cross-org: community rating LIVE-template existence check is global-by-design (spec §5)',
    });
    if (!template) {
      throw new NotFoundException(`Community template ${templateId} not found`);
    }
  }
}
