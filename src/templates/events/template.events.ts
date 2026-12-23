import type { TemplateReportReasonENUM, TemplateScopeENUM } from '@kineticflux/shared-dto';

/**
 * Event names emitted by TemplateService.
 * <feature>.<action> per KFEventEmitterV2 regex; action may use snake_case.
 */
export const TEMPLATE_CREATED = 'template.created';
export const TEMPLATE_UPDATED = 'template.updated';
export const TEMPLATE_ARCHIVED = 'template.archived';
export const TEMPLATE_UNARCHIVED = 'template.unarchived';
export const TEMPLATE_DELETED = 'template.deleted';
export const TEMPLATE_PLATFORM_INGESTED_FROM_ORG = 'template.platform_ingested_from_org';
export const TEMPLATE_TEST_RUN_STARTED = 'template.test_run_started';

// ----- COMMUNITY scope events (spec 2026-07-04-community-templates-design.md) -----
export const TEMPLATE_COMMUNITY_PUBLISHED = 'template.community_published';
export const TEMPLATE_SCAN_COMPLETED = 'template.scan_completed';
export const TEMPLATE_APPROVED = 'template.approved';
export const TEMPLATE_REJECTED = 'template.rejected';
export const TEMPLATE_SUSPENDED = 'template.suspended';
export const TEMPLATE_REINSTATED = 'template.reinstated';
export const TEMPLATE_REPORTED = 'template.reported';
export const TEMPLATE_RATED = 'template.rated';
export const TEMPLATE_INSTALLED = 'template.installed';

export interface CommunityTemplatePublishedPayload {
  actorUserId: string;
  templateId: string;
  organizationId: string;
  /** INITIAL = first publish (primary graph); UPDATE = staged pending graph. */
  mode: 'INITIAL' | 'UPDATE';
}

export interface TemplateTestRunStartedPayload {
  templateId: string;
  runId: string;
  ephemeralFlowId: string;
  organizationId: string;
  actorUserId: string;
}

export interface TemplateMutationPayload {
  templateId: string;
  scope: TemplateScopeENUM;
  organizationId: string | null;
  name?: string;
  actorUserId: string;
}

// ----- Rating / report payloads (community-templates Task 8, spec §6) -----

export interface TemplateRatedPayload {
  templateId: string;
  organizationId: string;
  userId: string;
}

export interface TemplateReportedPayload {
  templateId: string;
  organizationId: string;
  reason: TemplateReportReasonENUM;
}

/**
 * Emitted when a LIVE row is suspended — either the 3-distinct-org
 * auto-suspend threshold (spec §6, `trigger: 'REPORT_THRESHOLD'`,
 * `organizationId: null` because the suspend is triggered by reports
 * aggregated across multiple orgs, not attributable to any single one) or a
 * PLATFORM_ADMIN manual suspend (community-templates Task 9, spec §9,
 * `trigger: 'ADMIN'`, `organizationId` is the template's owning org and
 * `actorUserId` is the admin who acted).
 */
export interface TemplateSuspendedPayload {
  templateId: string;
  organizationId: string | null;
  trigger: 'ADMIN' | 'REPORT_THRESHOLD';
  actorUserId?: string;
}

// ----- PLATFORM_ADMIN review-queue payloads (community-templates Task 9, spec §9) -----

export interface TemplateApprovedPayload {
  templateId: string;
  organizationId: string;
  actorUserId: string;
}

export interface TemplateRejectedPayload {
  templateId: string;
  organizationId: string;
  reason: string;
  actorUserId: string;
}

export interface TemplateReinstatedPayload {
  templateId: string;
  organizationId: string;
  actorUserId: string;
}
