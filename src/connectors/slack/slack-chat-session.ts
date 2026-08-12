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

/**
 * The session-key strategies this ingress can actually evaluate.
 *
 * The runner's `SlackChatTrigger.configSchema` advertises a fourth member,
 * `CUSTOM`, and states that the value "must match the value the svc ingress
 * uses" — see {@link normalizeSessionKeyStrategy} for why CUSTOM is not in this
 * union.
 */
export type SlackSessionKeyStrategy = 'THREAD' | 'CHANNEL' | 'USER';

const SUPPORTED_STRATEGIES: ReadonlySet<string> = new Set<SlackSessionKeyStrategy>(['THREAD', 'CHANNEL', 'USER']);

/**
 * Map a stored `config.sessionKeyStrategy` onto a strategy this ingress can
 * evaluate, reporting anything it could not honour so the caller can log it.
 *
 * CUSTOM IS DELIBERATELY UNSUPPORTED, not merely unimplemented. The runner
 * documents it as "session key supplied by the flow author via a preceding
 * component" — but a trigger is by definition the FIRST vertex of a run, so
 * there is no preceding component, and no field in `configSchema` carries a
 * key or a template the ingress could evaluate. The session key must exist
 * BEFORE the run is enqueued (it is what the conversation row is keyed by), so
 * nothing produced inside the run can supply it. A CUSTOM row therefore has no
 * honest interpretation here.
 *
 * There is no earlier place to reject it: `sessionKeyStrategy` is absent from
 * `WebhookTriggerConfigDTO` (so the trigger CRUD path 400s the whole field
 * under the global `forbidNonWhitelisted` ValidationPipe) and absent from
 * `buildConnectorWebhookExtraConfig` (so the flow-graph sync path never writes
 * it either). With no save-time seam to reject at, the ingress falls back to
 * the schema default — THREAD — and the caller logs the misconfiguration at
 * ERROR so it is visible rather than silent.
 *
 * Comparison is case-sensitive on purpose: the runner enum is uppercase, so a
 * lowercase value is a config error and must surface as one, not be repaired.
 */
export function normalizeSessionKeyStrategy(raw: unknown): { strategy: SlackSessionKeyStrategy; unsupported: string | null } {
  if (typeof raw === 'string' && SUPPORTED_STRATEGIES.has(raw)) {
    return { strategy: raw as SlackSessionKeyStrategy, unsupported: null };
  }
  return { strategy: 'THREAD', unsupported: typeof raw === 'string' ? raw : null };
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

/**
 * Derive the conversation identity for one inbound Slack chat event.
 *
 * `strategy` scopes conversation MEMORY — which past turns the flow sees as
 * part of "this conversation". It deliberately does NOT move `channelRef`,
 * which is the reply ADDRESS: a channel- or user-scoped session still answers
 * in the thread the message arrived on, because posting a reply somewhere other
 * than where the question was asked is never what the wider scope meant.
 *
 * Key grammar per strategy:
 *   THREAD  — `slack:<team>:im:<user>` for DMs, else `slack:<team>:<channel>:<threadRoot>`
 *   CHANNEL — `slack:<team>:channel:<channel>`
 *   USER    — `slack:<team>:user:<user>`
 *
 * THREAD's grammar is LEGACY and must not change: rows already exist under it,
 * and a new shape would silently orphan every live conversation. The two new
 * strategies carry an explicit `channel:`/`user:` discriminator instead of
 * following THREAD's positional shape, so they cannot collide with a THREAD key
 * (that would need a channel literally named `channel`/`user` AND a message ts
 * equal to a channel id).
 */
export function deriveSlackChatSession(payload: Record<string, unknown>, strategy: SlackSessionKeyStrategy = 'THREAD'): DerivedChatSession {
  const team = typeof payload['team_id'] === 'string' ? payload['team_id'] : '';
  const event = (payload['event'] ?? {}) as Record<string, unknown>;
  const channel = typeof event['channel'] === 'string' ? event['channel'] : undefined;
  const user = typeof event['user'] === 'string' ? event['user'] : undefined;
  const ts = typeof event['ts'] === 'string' ? event['ts'] : undefined;
  const threadTs = typeof event['thread_ts'] === 'string' ? event['thread_ts'] : undefined;
  const channelType = typeof event['channel_type'] === 'string' ? event['channel_type'] : undefined;
  const text = typeof event['text'] === 'string' ? event['text'] : '';

  const isDirectMessage = channelType === 'im';
  // Thread root as THREAD has always computed it. `?? ''` for the non-DM case
  // is load-bearing for the legacy key grammar, so it is kept verbatim.
  const threadRoot = threadTs ?? ts ?? '';
  const effectiveThread = isDirectMessage ? (threadTs ?? ts) : threadRoot;

  let sessionId: string;
  switch (strategy) {
    case 'CHANNEL':
      sessionId = `slack:${team}:channel:${channel ?? 'unknown'}`;
      break;
    case 'USER':
      sessionId = `slack:${team}:user:${user ?? 'unknown'}`;
      break;
    case 'THREAD':
    default:
      sessionId = isDirectMessage ? `slack:${team}:im:${user ?? 'unknown'}` : `slack:${team}:${channel ?? 'unknown'}:${threadRoot}`;
      break;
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
