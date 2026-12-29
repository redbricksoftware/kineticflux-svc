import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Repository } from 'typeorm';
import type { Template, TemplateRating } from '@kineticflux/shared-dto';
import { TemplateAttributionENUM, TemplateReviewStatusENUM, TemplateScopeENUM, TemplateStatusENUM } from '@kineticflux/shared-dto';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { TEMPLATE_RATED } from '../events/template.events.js';
import type { TemplateCaller } from './template.service.js';
import { TemplateRatingService } from './templateRating.service.js';

// ─── Fixtures ───────────────────────────────────────────────────────────────

const ORG_A = 'org-aaaa-0000-0000-000000000001';
const USER_ID = 'user-0000-0000-0000-000000000001';
const TPL_ID = 'tpl-0000-0000-0000-000000000001';

function makeTemplate(overrides: Partial<Template> = {}): Template {
  return {
    templateId: TPL_ID,
    scope: TemplateScopeENUM.COMMUNITY,
    organizationId: ORG_A,
    name: 'Community Template',
    description: null,
    icon: null,
    gradient: null,
    nodes: [],
    edges: [],
    createdBy: USER_ID,
    updatedBy: null,
    status: TemplateStatusENUM.ACTIVE,
    categories: [],
    organization: null,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    lockVersion: 1,
    aiSummary: null,
    aiUsageNotes: null,
    publishedByUserId: USER_ID,
    attribution: TemplateAttributionENUM.ANONYMOUS,
    reviewStatus: TemplateReviewStatusENUM.LIVE,
    scanVerdict: null,
    sourceFlowId: 'flow-1',
    installCount: 0,
    reportCount: 0,
    reviewNote: null,
    pendingNodes: null,
    pendingEdges: null,
    pendingScanVerdict: null,
    pendingMetadata: null,
    pendingReviewStatus: null,
    approvedAt: null,
    ...overrides,
  };
}

function makeCaller(overrides: Partial<TemplateCaller> = {}): TemplateCaller {
  return {
    userId: USER_ID,
    actingUserId: USER_ID,
    hasPlatformPermission: jest.fn().mockReturnValue(false),
    hasOrgRole: jest.fn().mockReturnValue(false),
    mayEditFlowsOf: () => true,
    membershipOrgIds: [ORG_A],
    ...overrides,
  };
}

/** Chainable insert-QueryBuilder mock matching `.createQueryBuilder().insert().into(...).values(...).orIgnore().execute()`. */
function makeInsertQb(identifiers: Array<Record<string, unknown> | undefined>) {
  const qb: Record<string, jest.Mock> = {
    insert: jest.fn(),
    into: jest.fn(),
    values: jest.fn(),
    orIgnore: jest.fn(),
    execute: jest.fn().mockResolvedValue({ identifiers }),
  };
  for (const key of Object.keys(qb)) {
    if (key !== 'execute') qb[key].mockReturnValue(qb);
  }
  return qb;
}

interface MockTemplateRead {
  findOne: jest.Mock;
}
interface MockRatingWrite {
  createQueryBuilder: jest.Mock;
  delete: jest.Mock;
}
interface MockEvents {
  sendMessage: jest.Mock;
}

describe('TemplateRatingService', () => {
  let service: TemplateRatingService;
  let templateRead: MockTemplateRead;
  let ratingWrite: MockRatingWrite;
  let events: MockEvents;

  beforeEach(() => {
    templateRead = { findOne: jest.fn().mockResolvedValue(makeTemplate()) };
    ratingWrite = {
      createQueryBuilder: jest.fn().mockReturnValue(makeInsertQb([{ ratingId: 'r-1' }])),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    events = { sendMessage: jest.fn().mockResolvedValue(undefined) };

    service = new TemplateRatingService(templateRead as unknown as Repository<Template>, ratingWrite as unknown as Repository<TemplateRating>, events as unknown as KFEventEmitterV2);
  });

  // ─── rate() ────────────────────────────────────────────────────────────

  describe('rate()', () => {
    it('403 when caller is not a member of orgId', async () => {
      const caller = makeCaller({ membershipOrgIds: ['some-other-org'] });
      await expect(service.rate(ORG_A, caller, TPL_ID)).rejects.toBeInstanceOf(ForbiddenException);
      expect(templateRead.findOne).not.toHaveBeenCalled();
      expect(ratingWrite.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('404 when the template is not a LIVE community row', async () => {
      templateRead.findOne.mockResolvedValue(null);
      await expect(service.rate(ORG_A, makeCaller(), TPL_ID)).rejects.toBeInstanceOf(NotFoundException);
      expect(templateRead.findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { templateId: TPL_ID, scope: TemplateScopeENUM.COMMUNITY, status: TemplateStatusENUM.ACTIVE, reviewStatus: TemplateReviewStatusENUM.LIVE },
        }),
      );
      const findOneCalls = templateRead.findOne.mock.calls as unknown[][];
      const comments = findOneCalls.map((args) => (args[0] as { comment?: unknown }).comment);
      expect(comments.some((c) => typeof c === 'string' && c.startsWith('@cross-org:'))).toBe(true);
      expect(ratingWrite.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('inserts via orIgnore and emits template.rated when a row was actually inserted', async () => {
      const qb = makeInsertQb([{ ratingId: 'r-1' }]);
      ratingWrite.createQueryBuilder.mockReturnValue(qb);

      await service.rate(ORG_A, makeCaller(), TPL_ID);

      expect(qb.insert).toHaveBeenCalled();
      expect(qb.into).toHaveBeenCalledWith(expect.anything());
      expect(qb.values).toHaveBeenCalledWith({ templateId: TPL_ID, userId: USER_ID });
      expect(qb.orIgnore).toHaveBeenCalled();
      expect(events.sendMessage).toHaveBeenCalledWith(TEMPLATE_RATED, { templateId: TPL_ID, organizationId: ORG_A, userId: USER_ID });
    });

    it('second call (already rated) is a no-op — orIgnore returns no identifiers, no duplicate event', async () => {
      ratingWrite.createQueryBuilder.mockReturnValue(makeInsertQb([]));

      await service.rate(ORG_A, makeCaller(), TPL_ID);

      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    it('treats a null identifier entry the same as no insert (defensive against a partial ON CONFLICT DO NOTHING result shape)', async () => {
      ratingWrite.createQueryBuilder.mockReturnValue(makeInsertQb([undefined]));

      await service.rate(ORG_A, makeCaller(), TPL_ID);

      expect(events.sendMessage).not.toHaveBeenCalled();
    });
  });

  // ─── unrate() ──────────────────────────────────────────────────────────

  describe('unrate()', () => {
    it('403 when caller is not a member of orgId', async () => {
      const caller = makeCaller({ membershipOrgIds: ['some-other-org'] });
      await expect(service.unrate(ORG_A, caller, TPL_ID)).rejects.toBeInstanceOf(ForbiddenException);
      expect(ratingWrite.delete).not.toHaveBeenCalled();
    });

    it('deletes by { templateId, userId }; no event, no LIVE-template gate', async () => {
      await service.unrate(ORG_A, makeCaller(), TPL_ID);

      expect(ratingWrite.delete).toHaveBeenCalledWith({ templateId: TPL_ID, userId: USER_ID });
      expect(templateRead.findOne).not.toHaveBeenCalled();
      expect(events.sendMessage).not.toHaveBeenCalled();
    });

    it('is idempotent — deleting a rating that does not exist does not throw', async () => {
      ratingWrite.delete.mockResolvedValue({ affected: 0 });
      await expect(service.unrate(ORG_A, makeCaller(), TPL_ID)).resolves.toBeUndefined();
    });
  });
});
