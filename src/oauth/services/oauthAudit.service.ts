import { Injectable, Logger } from '@nestjs/common';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { OauthEventName } from '../events/oauth.events.js';
import { isDeployedEnv } from '../../shared/config/isDeployedEnv.js';

/**
 * A payload key matching this pattern smells like raw credential material rather
 * than an id / kind / grantType / reason / count. OAuth audit payloads must never
 * carry the actual token, secret, code, or ticket — only descriptors of the
 * event — so a key hinting at that content is treated as a developer mistake.
 */
const DISALLOWED_KEY_RE = /token|secret|code|ticket/i;

/**
 * Central audit sink for the OAuth 2.1 authorization server (program C task 12).
 * Wraps {@link KFEventEmitterV2} so every OAuth mutation/decision emits through a
 * single choke point that enforces payload hygiene: the raw token/secret/code/
 * ticket must never reach the event bus (and, transitively, any event-log
 * consumer).
 *
 * Guard behavior on a disallowed key:
 *  - dev/test (`!isDeployedEnv()`) — THROW, so the offending call site is caught
 *    before it ships.
 *  - production/staging — never crash an audit call: drop the offending keys,
 *    log a warning, and emit the remaining safe fields.
 */
@Injectable()
export class OauthAuditService {
  private readonly logger = new Logger(OauthAuditService.name);

  constructor(private readonly events: KFEventEmitterV2) {}

  /** Emit an OAuth audit event. `payload` carries ids/kinds/grantType/reason/counts ONLY. */
  record(event: OauthEventName, payload: Record<string, unknown>): void {
    const offending = Object.keys(payload).filter((key) => DISALLOWED_KEY_RE.test(key));
    if (offending.length === 0) {
      this.events.emit(event, payload);
      return;
    }

    if (!isDeployedEnv()) {
      // Fail loud in dev/test — a secret-looking key is a leak we refuse to emit.
      throw new Error(`OauthAuditService.record("${event}"): refusing payload key(s) that look like secret material: ${offending.join(', ')}`);
    }

    // Deployed: an audit call must never take down a request. Strip the offending
    // keys, emit the rest, and leave a breadcrumb for whoever added them.
    this.logger.warn(`dropped disallowed audit payload key(s) from "${event}": ${offending.join(', ')}`);
    const safe: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(payload)) {
      if (!DISALLOWED_KEY_RE.test(key)) safe[key] = value;
    }
    this.events.emit(event, safe);
  }
}
