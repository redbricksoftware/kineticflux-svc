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
 * The two ASSIST-PLATFORM-COST-CENTER shapes below are NEW rather than moved,
 * so there is no prior expression to preserve — but they are pinned the same
 * literal way, because the reason for pinning is the same: once a key shape has
 * written rows to the ledger, changing it orphans them.
 *
 * These are intentionally literal rather than expressed in terms of the
 * functions under test — a test that rebuilt the expected value by calling the
 * same helper would pass no matter what the helper did.
 */
import { assistTitleUsageKey, assistTurnUsageKey, communityTemplateScreenUsageKey, componentAssistUsageKey, proServiceQuoteUsageKey } from './assistUsageIdempotencyKey.js';

const MESSAGE_ID = '019fc756-e030-747d-80c7-531986778602';
const CONVERSATION_ID = '019fc756-e030-747d-80c7-4a36b0af6b30';
const REQUEST_ID = '019fc756-e030-747d-80c7-6a1b2c3d4e5f';
const SCREEN_ID = '019fc756-e030-747d-80c7-7b2c3d4e5f60';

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

  // ASSIST-PLATFORM-COST-CENTER (ruling #19). Both sites are platform-cost-
  // center funded, and both are NEW key spaces — so unlike the two bare-UUID
  // shapes above, they get a prefix from the start rather than inheriting the
  // collision hazard the module header documents.
  describe('the two platform-cost-center sites', () => {
    it('the quote key is the request id under a pro-service-quote namespace', () => {
      expect(proServiceQuoteUsageKey(REQUEST_ID)).toBe('pro-service-quote:019fc756-e030-747d-80c7-6a1b2c3d4e5f');
    });

    it('the screen key is the screening-pass id under a community-template-screen namespace', () => {
      expect(communityTemplateScreenUsageKey(SCREEN_ID)).toBe('community-template-screen:019fc756-e030-747d-80c7-7b2c3d4e5f60');
    });

    it('both are pure functions of their input — a retry within one unit of work reproduces the key', () => {
      expect(proServiceQuoteUsageKey(REQUEST_ID)).toBe(proServiceQuoteUsageKey(REQUEST_ID));
      expect(communityTemplateScreenUsageKey(SCREEN_ID)).toBe(communityTemplateScreenUsageKey(SCREEN_ID));
    });

    // The prefixes are what make the flat per-org key space safe. Fed the SAME
    // raw uuid, every shape in this module must still produce a distinct key —
    // otherwise a quote draft and a screening pass that happened to share an id
    // would dedup into one another and one of the two spends would vanish.
    it('no two shapes collide on the same raw id', () => {
      const id = REQUEST_ID;
      const keys = [assistTurnUsageKey(id), assistTitleUsageKey(id), componentAssistUsageKey(id), proServiceQuoteUsageKey(id), communityTemplateScreenUsageKey(id)];
      // assistTurn and componentAssist are BOTH the bare id — the known hazard
      // the module header documents. Everything else must be distinct from them
      // and from each other.
      expect(new Set(keys).size).toBe(keys.length - 1);
      expect(proServiceQuoteUsageKey(id)).not.toBe(communityTemplateScreenUsageKey(id));
      expect(proServiceQuoteUsageKey(id)).not.toBe(id);
      expect(communityTemplateScreenUsageKey(id)).not.toBe(id);
    });
  });
});
