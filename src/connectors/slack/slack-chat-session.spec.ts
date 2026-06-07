import { deriveSlackChatSession, shouldDropSlackEvent } from './slack-chat-session.js';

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
