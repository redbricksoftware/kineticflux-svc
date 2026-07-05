/**
 * Event names emitted by the consent module.
 * Two-segment <feature>.<action> per KFEventEmitterV2 strict regex.
 */
export const CONSENT_NOTICE_CREATED = 'consent.notice_created';
export const CONSENT_NOTICE_UPDATED = 'consent.notice_updated';
export const CONSENT_NOTICE_PUBLISHED = 'consent.notice_published';
export const CONSENT_NOTICE_VERSION_BUMPED = 'consent.notice_version_bumped';
export const CONSENT_NOTICE_ARCHIVED = 'consent.notice_archived';
export const CONSENT_ACKNOWLEDGED = 'consent.acknowledged';

export interface ConsentNoticeMutationPayload {
  noticeId: string;
  key: string;
  version: number;
  actorUserId: string;
}

export interface ConsentAcknowledgedPayload {
  noticeId: string;
  noticeVersion: number;
  organizationId: string;
  userId: string | null;
  ackedByUserId: string;
}
