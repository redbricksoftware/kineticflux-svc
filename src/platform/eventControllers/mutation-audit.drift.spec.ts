/**
 * SVC-TEST-112 / SVC-TEST-116 — mutation-audit DRIFT GATE.
 *
 * SVC-SEC-134's systemic root cause was that audit coverage rotted silently:
 * new mutation events shipped with no @OnEvent handler in MutationAuditConsumer
 * (the only durable-audit writer) and nothing failed CI. This spec closes that
 * hole. It STATICALLY enumerates every event name svc emits — both direct
 * `.emit('literal')` / `.sendMessage('literal')` calls AND every event-name
 * constant declared in an `events/` registry directory — and asserts each is
 * a member of {handlers in MutationAuditConsumer ∪ a documented explicit-skip
 * allowlist}. When a new mutation event ships without an audit decision, this
 * test goes red.
 *
 * The allowlist below is the audit-scope contract: every entry is an event that
 * is deliberately NOT written to platform_audit_logs, with the reason. Adding an
 * event here is an explicit "this mutation does not need a durable audit row"
 * decision — make it consciously.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = join(HERE, '..', '..'); // src/platform/eventControllers -> src
const CONSUMER = join(HERE, 'mutation-audit.consumer.ts');

// <feature>.<action> or <feature>.<subject>.<action>, matching KFEventEmitterV2.
const EVENT_NAME = /^[a-z]+(?:_[a-z]+)*(?:\.[a-z]+(?:_[a-z]+)*){1,2}$/;

function walk(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) walk(p, acc);
    else if (p.endsWith('.ts') && !p.endsWith('.spec.ts')) acc.push(p);
  }
  return acc;
}

/** Event names with an @OnEvent handler in MutationAuditConsumer. */
function auditedEvents(): Set<string> {
  const src = readFileSync(CONSUMER, 'utf8');
  const out = new Set<string>();
  for (const m of src.matchAll(/@OnEvent\(\s*['"`]([^'"`]+)['"`]\s*\)/g)) out.add(m[1]);
  return out;
}

/**
 * Every event name svc emits: direct `.emit`/`.sendMessage` string literals
 * across all source, PLUS every event-name literal declared in an `events/`
 * registry directory (those files exist solely to name emitted events; the
 * emit sites reference them by constant). Both are unioned so a
 * constant-based emit (e.g. template.*, assist.*, mcp_server.*) is covered too.
 */
function emittedEvents(): Set<string> {
  const files = walk(SRC_ROOT);
  const out = new Set<string>();
  const emitLit = /\.(?:emit|sendMessage)\(\s*(['"`])([a-zA-Z][\w.]*)\1/g;
  const strLit = /(['"`])([a-z][\w.]*)\1/g;
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    for (const m of src.matchAll(emitLit)) if (EVENT_NAME.test(m[2])) out.add(m[2]);
    if (/[/\\]events[/\\]/.test(f)) {
      for (const m of src.matchAll(strLit)) if (EVENT_NAME.test(m[2])) out.add(m[2]);
    }
  }
  return out;
}

/**
 * Explicit-skip allowlist — events deliberately NOT written to
 * platform_audit_logs. Each group carries the rationale.
 */
const DOCUMENTED_SKIP: ReadonlySet<string> = new Set<string>([
  // Manually audited via auditPlatformAction() in organization.service — a
  // durable row already exists (SVC-SEC-134 explicitly excludes these).
  'organization.updated',
  'organization.deleted',

  // High-volume run/artifact lifecycle — system-generated, no interactive
  // actor; belongs in run/metering telemetry, not the platform audit sink.
  'artifact.created',
  'artifact.deleted',
  'artifact.expired',
  'artifact.sweep_aborted',
  'artifact.sweep_failed',
  'run.artifacts_reconciled',
  'run.cost_rolled_up',
  // Flow-compute flux-credit debit, emitted once per run by a terminal-event
  // listener or the catch-up sweep — system-generated, no interactive actor,
  // one per run. The durable record of the charge is token-svc's
  // flow_compute_events row (which is what the balance is computed from); a
  // platform_audit_logs row would duplicate it without adding accountability.
  'run.compute_charged',
  'run.failed',
  'run.retrying',
  'run.vertex.usage_recorded',
  'metering.record_dropped',

  // Platform-admin dropped-usage replay (POST /admin/metering/dropped-usage/
  // :id/replay) — durably audited via @AuditPlatformAccess, whose interceptor
  // calls auditPlatformAction() to write a platform_audit_logs row (the same
  // mechanism as organization.* above). The service-side .emit() is an
  // in-process signal, not the audit path; a MutationAuditConsumer @OnEvent
  // handler would double-audit.
  'metering.record_replayed',

  // Background system recompute / infra monitoring — no org actor, high volume.
  'dependency_graph.recomputed',
  'dependency_graph.drift_detected',
  'dependency_graph.reconciled',
  'platform.health.transition',
  'platform.worker.transition',

  // Ingress / outbound webhook signals — read-only or delivery telemetry, not
  // a state mutation the platform audit trail needs.
  'webhook.accepted',
  'webhook.rejected',
  'webhook.outbound.dispatched',
  'pro_service_quote.webhook_failed',

  // Trigger polling scheduler — system-driven, high volume.
  'trigger.poll_scheduled',
  'trigger.poll_unscheduled',

  // Advisory flow edit-locks — concurrency mechanism, not a security mutation.
  'flow.locked',
  'flow.unlocked',

  // Org-level membership + notifications + flow-todo + taxonomy — ordinary
  // org-scoped activity; candidates for a future org-level audit surface but
  // out of the SVC-SEC-134 platform-privilege scope.
  'membership.created',
  'membership.updated',
  'membership.deleted',
  'notification.created',
  'notification.read',
  'notification.read_all',
  'flow_todo_item.created',
  'flow_todo_item.updated',
  'flow_todo_item.deleted',
  'category.created',
  'category.updated',
  'category.deleted',

  // Assist feature (conversation / user-config internals) — explicitly out of
  // this task's scope; the audited assist.* set (created/reset/message/mode/
  // config) is handled in the consumer.
  'assist.conversation.deleted',
  'assist.conversation.titled',
  'assist.user_config.updated',
  'assist.user_config.deleted',
  'conversation.message.appended',
  'conversation.summarized',

  // Consent notices — separate consent subsystem with its own event log; not in
  // the platform-privilege audit scope.
  'consent.acknowledged',
  'consent.notice_created',
  'consent.notice_updated',
  'consent.notice_published',
  'consent.notice_archived',
  'consent.notice_version_bumped',

  // MCP-server management + OAuth-provider subsystems — distinct features with
  // their own event streams; candidates for audit coverage but out of scope.
  // EXCEPTION: `mcp_server.tool.invoked` IS audited (see the consumer handler) —
  // it is the runtime, externally-reachable surface of a virtual MCP server, so
  // its invocation trail belongs in the durable platform audit sink.
  'mcp_server.created',
  'mcp_server.updated',
  'mcp_server.deleted',
  'mcp_server.flow.assigned',
  'mcp_server.flow.removed',
  'mcp_server.client.created',
  'mcp_server.client.revoked',
  'oauth.client.registered',
  'oauth.client.minted',
  'oauth.client.disabled',
  'oauth.consent.granted',
  'oauth.consent.denied',
  'oauth.token.issued',
  'oauth.token.refused',
  'oauth.refresh.reuse_detected',
  // SVC-SEC-135: the BENIGN half of the reuse signal — a concurrent double-submit
  // whose successor is still live. Deliberately not a durable audit row: it is
  // ordinary client behaviour (parallel refreshes), emitted for rate observability
  // only, and auditing it would reintroduce the noise this event exists to separate
  // OUT of the reuse_detected alarm.
  'oauth.refresh.replay_grace',
  'oauth.gc.swept',

  // Org-scoped tier config (distinct from platform tier_registry.*, which IS
  // audited).
  'tier.org_config.updated',

  // Community-template engagement + scan signals — engagement telemetry or
  // WS-7 (community-scan) territory; the moderation + lifecycle mutations are
  // audited in the consumer.
  'template.rated',
  'template.reported',
  'template.installed',
  'template.scan_completed',
  'template.test_run_started',
  'template.platform_ingested_from_org',

  // Auto-diagnosis lifecycle (AUTODIAG) — system-generated telemetry with NO
  // interactive actor: `diagnosis.created` fires automatically off a terminal run
  // failure (the eligibility trigger), and `diagnosis.completed`/`diagnosis.failed`
  // are emitted by the fire-and-forget diagnosis job. Same rationale as the run.*
  // lifecycle above — org-scoped feature telemetry, not a platform-privilege
  // mutation for the SVC-SEC-134 audit sink. Candidate for a future org-level
  // audit surface, out of platform-privilege scope.
  'diagnosis.created',
  'diagnosis.completed',
  'diagnosis.failed',
]);

describe('mutation-audit drift gate (SVC-TEST-112 / SVC-SEC-134)', () => {
  const audited = auditedEvents();
  const emitted = emittedEvents();

  it('every emitted event has an audit handler OR a documented explicit skip', () => {
    const uncovered = [...emitted].filter((e) => !audited.has(e) && !DOCUMENTED_SKIP.has(e)).sort();
    expect(uncovered).toEqual([]);
  });

  it('no event is both audited AND skip-listed (a decision must be unambiguous)', () => {
    const both = [...DOCUMENTED_SKIP].filter((e) => audited.has(e)).sort();
    expect(both).toEqual([]);
  });

  it('the skip allowlist has no stale entries (every skip is actually emitted)', () => {
    const stale = [...DOCUMENTED_SKIP].filter((e) => !emitted.has(e)).sort();
    expect(stale).toEqual([]);
  });

  it('the SVC-SEC-134 privilege/RBAC + SVC-SEC-168 moderation events ARE audited (regression guard for handler removal)', () => {
    const mustAudit = [
      'user.platform_role.granted',
      'user.platform_role.revoked',
      'role.created',
      'role.updated',
      'role.deleted',
      'role.permissions.updated',
      'organization.created',
      'organization.run_settings_updated',
      'flow.hard_deleted',
      'flow.restored',
      'template.approved',
      'template.rejected',
      'template.suspended',
      'template.reinstated',
    ];
    const missing = mustAudit.filter((e) => !audited.has(e));
    expect(missing).toEqual([]);
  });

  it('discriminates: a synthetic un-handled mutation event would fail the gate', () => {
    const fake = 'newfeature.privileged_thing_created';
    expect(audited.has(fake)).toBe(false);
    expect(DOCUMENTED_SKIP.has(fake)).toBe(false);
    // => it would land in `uncovered` above and fail CI, which is the point.
  });

  it('sanity: the static scan found a non-trivial set of events', () => {
    expect(emitted.size).toBeGreaterThan(100);
    expect(audited.size).toBeGreaterThan(80);
  });
});
