import { Module } from '@nestjs/common';
import { TokenSvcModule } from '../../token-svc/token-svc.module.js';
import { AssistUsageRecorder } from './assistUsageRecorder.service.js';

/**
 * Assist LLM-spend metering, as a module small enough that anyone can import it.
 *
 * ── Why this exists ───────────────────────────────────────────────────────
 * `AssistUsageRecorder` used to be provided by (and exported from)
 * `AssistModule`, which worked only for consumers that could afford to import
 * the whole Assist surface. `TemplatesModule` cannot: `AssistModule` already
 * imports `TemplatesModule`, so the reverse edge is a cycle. The community-
 * template LLM moderation screen needs metering all the same.
 *
 * The alternative — letting `TemplatesModule` import `TokenSvcModule` and
 * provide its own recorder instance — would have worked (the recorder is
 * stateless, so a second instance is harmless), and it is the wrong shape: the
 * billing decision, the wire body and the failure posture would then exist in
 * two module graphs, and the next site would make it three. One wire builder,
 * one place.
 *
 * ── Why it is cycle-free by construction ──────────────────────────────────
 * Its only import is `TokenSvcModule`, which imports neither `AssistModule` nor
 * `AssistConfigModule` nor `TemplatesModule`. Nothing here reaches back into the
 * Assist surface, so this module is safe to import from anywhere — including
 * modules that `AssistModule` itself imports.
 *
 * Keep it that way. If a future consumer needs something from `AssistModule` in
 * order to meter, that dependency belongs at the call site, not here.
 */
@Module({
  imports: [TokenSvcModule],
  providers: [AssistUsageRecorder],
  exports: [AssistUsageRecorder],
})
export class AssistUsageModule {}
