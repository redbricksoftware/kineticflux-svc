// Three-segment <feature>.<subject>.<action> vocabulary used by AssistService.
// KFEventEmitterV2.emit accepts both two-segment (legacy) and three-segment names.
export const ASSIST_EVENTS = {
  CONVERSATION_CREATED: 'assist.conversation.created',
  CONVERSATION_RESET: 'assist.conversation.reset',
  MESSAGE_CREATED: 'assist.message.created',
  MESSAGE_COMPLETED: 'assist.message.completed',
  FLOW_MUTATED: 'assist.flow.mutated',
  // FU-9: undo emits this INSTEAD of FLOW_MUTATED so the audit log / consumers can
  // tell a one-click revert apart from a forward Assist mutation (both change the
  // graph, but only one is the user undoing the prior turn).
  FLOW_REVERTED: 'assist.flow.reverted',
  SECRET_CREATED_FROM_FORM: 'assist.secret.created_from_form',
  CONVERSATION_DELETED: 'assist.conversation.deleted',
  CONVERSATION_TITLED: 'assist.conversation.titled',
} as const;

export type AssistEventName = (typeof ASSIST_EVENTS)[keyof typeof ASSIST_EVENTS];
