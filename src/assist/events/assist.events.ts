// Three-segment <feature>.<subject>.<action> vocabulary used by AssistService.
// KFEventEmitterV2.emit accepts both two-segment (legacy) and three-segment names.
export const ASSIST_EVENTS = {
  CONVERSATION_CREATED: 'assist.conversation.created',
  CONVERSATION_RESET: 'assist.conversation.reset',
  MESSAGE_CREATED: 'assist.message.created',
  MESSAGE_COMPLETED: 'assist.message.completed',
  FLOW_MUTATED: 'assist.flow.mutated',
  SECRET_CREATED_FROM_FORM: 'assist.secret.created_from_form',
} as const;

export type AssistEventName = (typeof ASSIST_EVENTS)[keyof typeof ASSIST_EVENTS];
