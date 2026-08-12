import { ChannelKindENUM, PrincipalTypeENUM, SessionKeyStrategyENUM } from '@kineticflux/shared-dto/enums/conversation.enum';
import { toSessionKeyStrategy } from '../../triggers/services/connectorWebhookTriggers.js';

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
 * The session-key strategies this ingress can evaluate.
 *
 * Now an alias of shared-dto's `SessionKeyStrategyENUM` rather than a local
 * union. When this file was written the runner advertised a fourth member,
 * `CUSTOM`, and the enum carried it too, so a local union was the only way to
 * say "the three I can honour". Both have since dropped it (runner
 * `slack_chat_trigger` v2, shared-dto v0.0.301) precisely because no ingress can
 * honour it — see the enum's own doc comment — so the platform vocabulary and
 * the evaluable set are one and the same, and the alias exists only to keep the
 * name this module's callers already use.
 */
export type SlackSessionKeyStrategy = SessionKeyStrategyENUM;

/**
 * Map a stored `config.sessionKeyStrategy` onto a strategy this ingress can
 * evaluate, reporting anything it could not honour so the caller can log it.
 *
 * Membership comes from `toSessionKeyStrategy`, the same test the flow-save path
 * uses to decide what may be STORED — so what can be stored and what can be
 * honoured cannot drift. Both sit downstream of `SessionKeyStrategyENUM`, which
 * `WebhookTriggerConfigDTO` `@IsEnum`s on the PATCH path and the runner's config
 * schema validates on the canvas side.
 *
 * A value this returns as `unsupported` is now a genuinely exceptional state
 * rather than the expected one: as of the provisioning fix all three write paths
 * reject or drop an unknown value before it reaches storage. What remains
 * reachable is a legacy row, a hand-written DB row, or a member removed from the
 * vocabulary after rows were written under it. The fallback stays THREAD — the
 * schema default, and the behaviour such a row already had — and the caller logs
 * at ERROR so it is visible rather than silent.
 */
export function normalizeSessionKeyStrategy(raw: unknown): { strategy: SlackSessionKeyStrategy; unsupported: string | null } {
  const known = toSessionKeyStrategy(raw);
  if (known !== null) return { strategy: known, unsupported: null };
  return { strategy: SessionKeyStrategyENUM.THREAD, unsupported: typeof raw === 'string' ? raw : null };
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
 *
 * ── DISCLOSURE: WHAT `USER` MEANS IN FRONT OF OTHER PEOPLE ────────────────
 * USER keys on `<team>:user:<user>` and nothing else — not the channel, not
 * the DM. That is the point (one assistant that remembers you wherever you
 * talk to it), but it has a consequence the key grammar alone does not make
 * obvious, and which the operator selecting it is the one who must understand:
 *
 *   ONE memory spans every channel and every DM, while replies are still
 *   posted IN THE CHANNEL the message arrived on (`channelRef` is deliberately
 *   strategy-independent — see above).
 *
 * So context a user established privately in a DM can inform — and be quoted
 * back by — a reply the bot posts in a public channel, in front of an audience
 * that never saw the original. Nothing here leaks across USERS or across orgs;
 * the surprise is entirely within one user's own history, and it is a surprise
 * about AUDIENCE, not about access control. CHANNEL and THREAD do not have it,
 * because their memory never outlives the place it was created in.
 *
 * This is a product decision, not a bug, and USER stays as-is. What it needs is
 * DISCLOSURE AT THE POINT OF SELECTION: whenever a canvas control for
 * `sessionKeyStrategy` ships, its option text and the manual entry must say
 * that USER shares one memory across channels and DMs while replying in-channel
 * — not merely "scopes memory per user". Today the strategy is settable only
 * through the trigger CRUD API (the Slack triggers declare no canvas inputs, so
 * `flowGraph.validator` 422s UNKNOWN_INPUT), which is why no UI copy exists to
 * carry the warning yet.
 *
 * Tracked with the canvas-input decision as `2026-08-12-slackcanvasinp-1-1`
 * (and this note as `2026-08-12-userstratdocs-1-1`) in the review tracker.
 */
export function deriveSlackChatSession(payload: Record<string, unknown>, strategy: SlackSessionKeyStrategy = SessionKeyStrategyENUM.THREAD): DerivedChatSession {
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
    case SessionKeyStrategyENUM.CHANNEL:
      sessionId = `slack:${team}:channel:${channel ?? 'unknown'}`;
      break;
    case SessionKeyStrategyENUM.USER:
      sessionId = `slack:${team}:user:${user ?? 'unknown'}`;
      break;
    case SessionKeyStrategyENUM.THREAD:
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
