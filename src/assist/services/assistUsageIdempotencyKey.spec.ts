/**
 * Byte-identical proof for the Assist key centralisation.
 *
 * The refactor's whole premise is that it moved WHERE keys are derived without
 * changing WHAT they are. Every key already written to token-svc's ledger was
 * produced by the old inline expressions; if this module emits anything else,
 * a re-post of the same work no longer dedups and bills a second time.
 *
 * So each case pins the produced value against the literal expression the call
 * site used before centralisation, quoted from the pre-refactor source:
 *
 *   turn      assist.service.ts                idempotencyKey: assistantMessageId
 *   title     org-conversation-title.service.ts  `assist-title:${params.conversationId}`
 *   popover   component-assist.service.ts       idempotencyKey: messageId
 *
 * These are intentionally literal rather than expressed in terms of the
 * functions under test — a test that rebuilt the expected value by calling the
 * same helper would pass no matter what the helper did.
 */
import { assistTitleUsageKey, assistTurnUsageKey, componentAssistUsageKey } from './assistUsageIdempotencyKey.js';

const MESSAGE_ID = '019fc756-e030-747d-80c7-531986778602';
const CONVERSATION_ID = '019fc756-e030-747d-80c7-4a36b0af6b30';

describe('Assist usage idempotency keys — byte-identical to the pre-centralisation values', () => {
  it('turn key is the bare assistant-message id', () => {
    expect(assistTurnUsageKey(MESSAGE_ID)).toBe('019fc756-e030-747d-80c7-531986778602');
  });

  it('title key is the assist-title: prefix + conversation id', () => {
    expect(assistTitleUsageKey(CONVERSATION_ID)).toBe('assist-title:019fc756-e030-747d-80c7-4a36b0af6b30');
  });

  it('popover key is the bare minted message id', () => {
    expect(componentAssistUsageKey(MESSAGE_ID)).toBe('019fc756-e030-747d-80c7-531986778602');
  });

  // Guards the property the CONTRACT depends on, not the implementation: the
  // same unit of work must key identically on every call, or a retry stops
  // deduping. A helper that ever folded in a timestamp or a random value would
  // red here even though each individual assertion above still passed.
  it('every key is a pure function of its input — a retry reproduces it exactly', () => {
    expect(assistTurnUsageKey(MESSAGE_ID)).toBe(assistTurnUsageKey(MESSAGE_ID));
    expect(assistTitleUsageKey(CONVERSATION_ID)).toBe(assistTitleUsageKey(CONVERSATION_ID));
    expect(componentAssistUsageKey(MESSAGE_ID)).toBe(componentAssistUsageKey(MESSAGE_ID));
  });

  // The title prefix is the one shape carrying a namespace, and it is load-bearing:
  // without it a title event would key on a bare conversation id and could dedup
  // against any other event that ever keys on one.
  it('the title key is namespaced away from a bare conversation id', () => {
    expect(assistTitleUsageKey(CONVERSATION_ID)).not.toBe(CONVERSATION_ID);
    expect(assistTitleUsageKey(CONVERSATION_ID).startsWith('assist-title:')).toBe(true);
  });
});
