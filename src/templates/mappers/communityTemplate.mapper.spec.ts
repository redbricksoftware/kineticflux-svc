import { TemplateAttributionENUM, TemplateReviewStatusENUM, TemplateScopeENUM, TemplateStatusENUM, type Category, type Template } from '@kineticflux/shared-dto';
import { toCommunityTemplateDetailDTO, toCommunityTemplateRowDTO } from './communityTemplate.mapper.js';

// ─── Fixtures ─────────────────────────────────────────────────────────────────
// Deliberately distinct UUID-shaped strings (no shared substrings) so the
// JSON.stringify absence assertions below are unambiguous — a false negative
// (test passes because two ids happen to share a prefix) would defeat the
// whole point of this spec.
const ORG_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const PUBLISHER_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const SOURCE_FLOW_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const TPL_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const ORG_NAME = 'Acme Rockets Inc';

function makeCategory(): Category {
  return {
    categoryId: 'cat-0000-0000-0000-000000000001',
    name: 'Marketing',
    icon: 'tag',
    color: 'BLUE',
    description: null,
    createdBy: null,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
  };
}

/** A FULL community-scope Template row — every column populated, including
 * every one of the sensitive columns the mapper must never emit. */
function makeFullCommunityTemplate(overrides: Partial<Template> = {}): Template {
  return {
    templateId: TPL_ID,
    scope: TemplateScopeENUM.COMMUNITY,
    organizationId: ORG_ID,
    organization: null,
    name: 'Stripe -> Slack payment alerts',
    description: 'Posts a Slack message on every successful charge.',
    icon: 'credit-card',
    gradient: 'sunset',
    nodes: [{ id: 'n1', type: 'component', position: { x: 0, y: 0 }, data: {} }],
    edges: [{ id: 'e1', source: 'n1', target: 'n2' }],
    createdBy: PUBLISHER_ID,
    updatedBy: PUBLISHER_ID,
    status: TemplateStatusENUM.ACTIVE,
    categories: [makeCategory()],
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-02T00:00:00.000Z'),
    lockVersion: 3,
    aiSummary: 'summary',
    aiUsageNotes: 'usage notes',
    publishedByUserId: PUBLISHER_ID,
    attribution: TemplateAttributionENUM.ORG_NAME,
    reviewStatus: TemplateReviewStatusENUM.LIVE,
    // Scan verdict deliberately contains a distinctive marker string so the
    // "scanVerdict" key-absence assertion below has teeth even if the JSON
    // serializer ever changed key-casing behavior.
    scanVerdict: { findings: ['scan-detail-must-never-leak-cross-org'] } as unknown as Template['scanVerdict'],
    sourceFlowId: SOURCE_FLOW_ID,
    installCount: 42,
    reportCount: 1,
    reviewNote: 'looks fine',
    pendingNodes: null,
    pendingEdges: null,
    pendingScanVerdict: null,
    // SVC-SEC-242: staged metadata is UNSCREENED publisher prose awaiting scan
    // — the one thing this whole change exists to keep out of the cross-org
    // catalog. Populated (not null) so the key-absence assertions below have
    // teeth, exactly like the scanVerdict sentinel above.
    pendingMetadata: { name: 'staged-name-must-never-leak-cross-org', description: 'staged-desc-must-never-leak-cross-org', icon: null, gradient: null, attribution: TemplateAttributionENUM.ORG_NAME },
    pendingReviewStatus: null,
    approvedAt: new Date('2026-01-03T00:00:00.000Z'),
    ...overrides,
  };
}

describe('toCommunityTemplateRowDTO', () => {
  // ─── attributionLabel ──────────────────────────────────────────────────────

  it('attribution=ORG_NAME → attributionLabel is the org display name', () => {
    const t = makeFullCommunityTemplate({ attribution: TemplateAttributionENUM.ORG_NAME });
    const dto = toCommunityTemplateRowDTO(t, { thumbsUpCount: 1, viewerHasThumbsUp: false, orgName: ORG_NAME });
    expect(dto.attributionLabel).toBe(ORG_NAME);
  });

  it('attribution=ANONYMOUS → attributionLabel is null, even when extras.orgName is supplied', () => {
    const t = makeFullCommunityTemplate({ attribution: TemplateAttributionENUM.ANONYMOUS });
    const dto = toCommunityTemplateRowDTO(t, { thumbsUpCount: 1, viewerHasThumbsUp: false, orgName: ORG_NAME });
    expect(dto.attributionLabel).toBeNull();
  });

  // ─── ANONYMITY INVARIANT (security-critical) ────────────────────────────────

  it('ANONYMITY INVARIANT: never emits organizationId / publishedByUserId / sourceFlowId / scanVerdict, and for ANONYMOUS not even the org name', () => {
    const t = makeFullCommunityTemplate({ attribution: TemplateAttributionENUM.ANONYMOUS });
    const dto = toCommunityTemplateRowDTO(t, { thumbsUpCount: 1, viewerHasThumbsUp: false, orgName: ORG_NAME });
    const json = JSON.stringify(dto);

    expect(json).not.toContain(ORG_ID);
    expect(json).not.toContain(PUBLISHER_ID);
    expect(json).not.toContain(SOURCE_FLOW_ID);
    expect(json).not.toContain('scanVerdict');
    expect(json).not.toContain('scan-detail-must-never-leak-cross-org');
    expect(json).not.toContain('staged-name-must-never-leak-cross-org');
    expect(json).not.toContain('staged-desc-must-never-leak-cross-org');
    expect(json).not.toContain(ORG_NAME);
  });

  it('ANONYMITY INVARIANT holds for ORG_NAME attribution too: org UUID / publisher UUID / sourceFlowId UUID / scanVerdict never leak (only the display name legitimately does)', () => {
    const t = makeFullCommunityTemplate({ attribution: TemplateAttributionENUM.ORG_NAME });
    const dto = toCommunityTemplateRowDTO(t, { thumbsUpCount: 1, viewerHasThumbsUp: false, orgName: ORG_NAME });
    const json = JSON.stringify(dto);

    expect(json).not.toContain(ORG_ID);
    expect(json).not.toContain(PUBLISHER_ID);
    expect(json).not.toContain(SOURCE_FLOW_ID);
    expect(json).not.toContain('scanVerdict');
    expect(json).not.toContain('scan-detail-must-never-leak-cross-org');
    expect(json).not.toContain('staged-name-must-never-leak-cross-org');
    expect(json).not.toContain('staged-desc-must-never-leak-cross-org');
    // The display name is the ONE legitimate exception for ORG_NAME attribution.
    expect(json).toContain(ORG_NAME);
  });

  // ─── whitelist shape ─────────────────────────────────────────────────────────

  it('maps exactly the CommunityTemplateRowDTO field set (no extra/leaked fields)', () => {
    const t = makeFullCommunityTemplate();
    const dto = toCommunityTemplateRowDTO(t, { thumbsUpCount: 7, viewerHasThumbsUp: true, orgName: ORG_NAME });

    expect(dto).toEqual({
      templateId: TPL_ID,
      name: t.name,
      description: t.description,
      icon: t.icon,
      gradient: t.gradient,
      categories: [expect.objectContaining({ categoryId: 'cat-0000-0000-0000-000000000001', name: 'Marketing' })],
      attributionLabel: ORG_NAME,
      installCount: 42,
      thumbsUpCount: 7,
      viewerHasThumbsUp: true,
      approvedAt: t.approvedAt!.toISOString(),
      createdAt: t.createdAt.toISOString(),
    });
  });

  it('approvedAt null → maps to null (not an ISO string of an invalid date)', () => {
    const t = makeFullCommunityTemplate({ approvedAt: null });
    const dto = toCommunityTemplateRowDTO(t, { thumbsUpCount: 0, viewerHasThumbsUp: false, orgName: null });
    expect(dto.approvedAt).toBeNull();
  });
});

describe('toCommunityTemplateDetailDTO', () => {
  it('extends the row DTO with nodes/edges while preserving every anonymity guarantee', () => {
    const t = makeFullCommunityTemplate({ attribution: TemplateAttributionENUM.ANONYMOUS });
    const dto = toCommunityTemplateDetailDTO(t, { thumbsUpCount: 0, viewerHasThumbsUp: false, orgName: ORG_NAME });

    expect(dto.nodes).toEqual(t.nodes);
    expect(dto.edges).toEqual(t.edges);

    const json = JSON.stringify(dto);
    expect(json).not.toContain(ORG_ID);
    expect(json).not.toContain(PUBLISHER_ID);
    expect(json).not.toContain(SOURCE_FLOW_ID);
    expect(json).not.toContain('scanVerdict');
    expect(json).not.toContain(ORG_NAME);
  });
});
