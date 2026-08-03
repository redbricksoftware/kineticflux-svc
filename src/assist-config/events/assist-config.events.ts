export const ASSIST_CONFIG_EVENTS = {
  PLATFORM_CONFIG_UPDATED: 'assist.platform_config.updated',
  ORG_CONFIG_UPDATED: 'assist.org_config.updated',
  MODE_CHANGED: 'assist.mode.changed',
  /**
   * SVC-SEC-094 — the org flipped its personal-BYO-key policy. Emitted
   * separately from MODE_CHANGED because it is a governance control an org can
   * change WITHOUT changing mode, and an auditor needs to see the flip on its
   * own: turning it OFF re-enables every user's personal key.
   */
  BYO_POLICY_CHANGED: 'assist.byo_policy.changed',
  USER_CONFIG_UPDATED: 'assist.user_config.updated',
  USER_CONFIG_DELETED: 'assist.user_config.deleted',
} as const;
