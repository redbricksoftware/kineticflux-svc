import { SessionKeyStrategyENUM } from '@kineticflux/shared-dto/enums/conversation.enum';
import { deriveSlackChatSession, normalizeSessionKeyStrategy, shouldDropSlackEvent } from './slack-chat-session.js';

describe('deriveSlackChatSession', () => {
  it('DM → continuous per-user session', () => {
    const r = deriveSlackChatSession({ team_id: 'T', event: { type: 'message', channel_type: 'im', channel: 'D1', user: 'U9', ts: '1.1', text: 'hi' } });
    expect(r.sessionId).toBe('slack:T:im:U9');
    expect(r.principalId).toBe('slack:T:U9');
    expect(r.channelRef).toEqual({ channel: 'D1', threadTs: '1.1' });
  });
  it('thread reply → thread session', () => {
    const r = deriveSlackChatSession({ team_id: 'T', event: { type: 'message', channel: 'C1', user: 'U9', ts: '2.2', thread_ts: '1.0', text: 'x' } });
    expect(r.sessionId).toBe('slack:T:C1:1.0');
    expect(r.channelRef).toEqual({ channel: 'C1', threadTs: '1.0' });
  });
  it('top-level mention → own ts becomes the thread root', () => {
    const r = deriveSlackChatSession({ team_id: 'T', event: { type: 'app_mention', channel: 'C1', user: 'U9', ts: '5.5', text: '<@B> hi' } });
    expect(r.sessionId).toBe('slack:T:C1:5.5');
    expect(r.channelRef).toEqual({ channel: 'C1', threadTs: '5.5' });
  });
});

// ---------------------------------------------------------------------------
// Session-key strategies (roulette 1-2)
// ---------------------------------------------------------------------------

describe('deriveSlackChatSession — sessionKeyStrategy', () => {
  /** Two messages in the SAME channel but DIFFERENT threads, from DIFFERENT users. */
  const threadA = { team_id: 'T', event: { type: 'message', channel: 'C1', user: 'U1', ts: '1.1', text: 'a' } };
  const threadB = { team_id: 'T', event: { type: 'message', channel: 'C1', user: 'U2', ts: '2.2', text: 'b' } };
  /** Same user, a DIFFERENT channel. */
  const otherChannel = { team_id: 'T', event: { type: 'message', channel: 'C2', user: 'U1', ts: '3.3', text: 'c' } };

  describe('THREAD (default, unchanged grammar)', () => {
    it('produces the SAME key with an explicit THREAD as with no argument at all', () => {
      // Back-compat pin: existing sessions were keyed by the no-argument call.
      expect(deriveSlackChatSession(threadA, SessionKeyStrategyENUM.THREAD).sessionId).toBe(deriveSlackChatSession(threadA).sessionId);
    });
    it('separates two threads in one channel', () => {
      expect(deriveSlackChatSession(threadA, SessionKeyStrategyENUM.THREAD).sessionId).toBe('slack:T:C1:1.1');
      expect(deriveSlackChatSession(threadB, SessionKeyStrategyENUM.THREAD).sessionId).toBe('slack:T:C1:2.2');
    });
    it('keeps the IM special case', () => {
      const r = deriveSlackChatSession({ team_id: 'T', event: { type: 'message', channel_type: 'im', channel: 'D1', user: 'U9', ts: '1.1', text: 'hi' } }, SessionKeyStrategyENUM.THREAD);
      expect(r.sessionId).toBe('slack:T:im:U9');
    });
  });

  describe('CHANNEL', () => {
    it('collapses every thread in a channel onto one session', () => {
      expect(deriveSlackChatSession(threadA, SessionKeyStrategyENUM.CHANNEL).sessionId).toBe('slack:T:channel:C1');
      expect(deriveSlackChatSession(threadB, SessionKeyStrategyENUM.CHANNEL).sessionId).toBe('slack:T:channel:C1');
    });
    it('separates different channels', () => {
      expect(deriveSlackChatSession(otherChannel, SessionKeyStrategyENUM.CHANNEL).sessionId).toBe('slack:T:channel:C2');
    });
    it('is not the THREAD key (the strategy actually changes the key)', () => {
      expect(deriveSlackChatSession(threadA, SessionKeyStrategyENUM.CHANNEL).sessionId).not.toBe(deriveSlackChatSession(threadA, SessionKeyStrategyENUM.THREAD).sessionId);
    });
    it('falls back to "unknown" when the event carries no channel', () => {
      expect(deriveSlackChatSession({ team_id: 'T', event: { type: 'message', user: 'U1', ts: '1.1', text: 'a' } }, SessionKeyStrategyENUM.CHANNEL).sessionId).toBe('slack:T:channel:unknown');
    });
  });

  describe('USER', () => {
    it('follows one user across channels and threads', () => {
      expect(deriveSlackChatSession(threadA, SessionKeyStrategyENUM.USER).sessionId).toBe('slack:T:user:U1');
      expect(deriveSlackChatSession(otherChannel, SessionKeyStrategyENUM.USER).sessionId).toBe('slack:T:user:U1');
    });
    it('separates different users in the same channel', () => {
      expect(deriveSlackChatSession(threadB, SessionKeyStrategyENUM.USER).sessionId).toBe('slack:T:user:U2');
    });
    it('is not the THREAD key (the strategy actually changes the key)', () => {
      expect(deriveSlackChatSession(threadA, SessionKeyStrategyENUM.USER).sessionId).not.toBe(deriveSlackChatSession(threadA, SessionKeyStrategyENUM.THREAD).sessionId);
    });
    it('falls back to "unknown" when the event carries no user', () => {
      expect(deriveSlackChatSession({ team_id: 'T', event: { type: 'message', channel: 'C1', ts: '1.1', text: 'a' } }, SessionKeyStrategyENUM.USER).sessionId).toBe('slack:T:user:unknown');
    });
  });

  describe('reply address is strategy-independent', () => {
    // channelRef is WHERE the bot replies; sessionKeyStrategy scopes conversation
    // MEMORY. Varying the reply address with the memory scope would move replies
    // out of the thread they answer, so channelRef stays byte-identical.
    // Iterating the enum rather than a literal list means a strategy added later
    // is covered by this invariant automatically.
    for (const strategy of Object.values(SessionKeyStrategyENUM)) {
      it(`${strategy}: keeps the triggering thread as the reply address`, () => {
        const r = deriveSlackChatSession({ team_id: 'T', event: { type: 'message', channel: 'C1', user: 'U1', ts: '2.2', thread_ts: '1.0', text: 'x' } }, strategy);
        expect(r.channelRef).toEqual({ channel: 'C1', threadTs: '1.0' });
        expect(r.principalId).toBe('slack:T:U1');
        expect(r.senderId).toBe('U1');
        expect(r.text).toBe('x');
      });
    }
  });
});

describe('normalizeSessionKeyStrategy', () => {
  it.each(['THREAD', 'CHANNEL', 'USER'] as const)('passes %s through as supported', (raw) => {
    expect(normalizeSessionKeyStrategy(raw)).toEqual({ strategy: raw, unsupported: null });
  });

  it('reports CUSTOM as unsupported and falls back to THREAD', () => {
    // CUSTOM cannot be honoured at ingress: the runner's config schema describes
    // it as "supplied by the flow author via a preceding component", and a
    // trigger has no preceding component nor any config field carrying a key.
    expect(normalizeSessionKeyStrategy('CUSTOM')).toEqual({ strategy: 'THREAD', unsupported: 'CUSTOM' });
  });

  it('reports an unrecognised strategy as unsupported and falls back to THREAD', () => {
    expect(normalizeSessionKeyStrategy('PER_MOON_PHASE')).toEqual({ strategy: 'THREAD', unsupported: 'PER_MOON_PHASE' });
  });

  it('is case-sensitive — a lowercase strategy is NOT silently accepted', () => {
    // The runner enum is uppercase; accepting 'thread' here would hide a real
    // config error rather than surface it.
    expect(normalizeSessionKeyStrategy('thread')).toEqual({ strategy: 'THREAD', unsupported: 'thread' });
  });
});

describe('shouldDropSlackEvent', () => {
  const bot = 'BUSER';
  it("drops the bot's own message (self)", () => {
    expect(shouldDropSlackEvent({ event: { type: 'message', user: 'BUSER', text: 'hi' } }, bot)).toBe(true);
  });
  it('drops bot_id messages', () => {
    expect(shouldDropSlackEvent({ event: { type: 'message', bot_id: 'B1', text: 'hi' } }, bot)).toBe(true);
  });
  it('drops message_changed / message_deleted subtypes', () => {
    expect(shouldDropSlackEvent({ event: { type: 'message', subtype: 'message_changed' } }, bot)).toBe(true);
  });
  it('drops empty/whitespace text', () => {
    expect(shouldDropSlackEvent({ event: { type: 'message', user: 'U9', text: '   ' } }, bot)).toBe(true);
  });
  it('drops non-message/app_mention event types', () => {
    expect(shouldDropSlackEvent({ event: { type: 'reaction_added', user: 'U9' } }, bot)).toBe(true);
  });
  it('keeps a normal human message', () => {
    expect(shouldDropSlackEvent({ event: { type: 'message', user: 'U9', text: 'hi' } }, bot)).toBe(false);
  });
  it('keeps an app_mention', () => {
    expect(shouldDropSlackEvent({ event: { type: 'app_mention', user: 'U9', text: '<@B> hi' } }, bot)).toBe(false);
  });
});
