import { ChannelKindENUM, PrincipalTypeENUM } from '@kineticflux/shared-dto/enums/conversation.enum';

const DROP_SUBTYPES = new Set(['message_changed', 'message_deleted', 'bot_message', 'channel_join', 'channel_leave']);

export interface DerivedChatSession {
  sessionId: string;
  principalId: string;
  principalType: PrincipalTypeENUM;
  channelKind: ChannelKindENUM;
  channelRef: { channel: string | undefined; threadTs: string | undefined };
  text: string;
  senderId: string | undefined;
}

export function shouldDropSlackEvent(payload: Record<string, unknown>, botUserId: string | undefined): boolean {
  const event = (payload['event'] ?? {}) as Record<string, unknown>;
  if (typeof event['bot_id'] === 'string') return true;
  if (botUserId && event['user'] === botUserId) return true;
  if (typeof event['subtype'] === 'string' && DROP_SUBTYPES.has(event['subtype'])) return true;
  const type = event['type'];
  if (type !== 'message' && type !== 'app_mention') return true;
  if (typeof event['text'] !== 'string' || event['text'].trim() === '') return true;
  return false;
}

export function deriveSlackChatSession(payload: Record<string, unknown>): DerivedChatSession {
  const team = typeof payload['team_id'] === 'string' ? payload['team_id'] : '';
  const event = (payload['event'] ?? {}) as Record<string, unknown>;
  const channel = typeof event['channel'] === 'string' ? event['channel'] : undefined;
  const user = typeof event['user'] === 'string' ? event['user'] : undefined;
  const ts = typeof event['ts'] === 'string' ? event['ts'] : undefined;
  const threadTs = typeof event['thread_ts'] === 'string' ? event['thread_ts'] : undefined;
  const channelType = typeof event['channel_type'] === 'string' ? event['channel_type'] : undefined;
  const text = typeof event['text'] === 'string' ? event['text'] : '';

  let sessionId: string;
  let effectiveThread: string | undefined;
  if (channelType === 'im') {
    sessionId = `slack:${team}:im:${user ?? 'unknown'}`;
    effectiveThread = threadTs ?? ts;
  } else {
    const root = threadTs ?? ts ?? '';
    sessionId = `slack:${team}:${channel ?? 'unknown'}:${root}`;
    effectiveThread = root;
  }

  return {
    sessionId,
    principalId: `slack:${team}:${user ?? 'unknown'}`,
    principalType: PrincipalTypeENUM.SLACK_USER,
    channelKind: ChannelKindENUM.SLACK,
    channelRef: { channel, threadTs: effectiveThread },
    text,
    senderId: user,
  };
}
