/**
 * SVC-TEST-112 / SVC-TEST-116 — mutation-audit DRIFT GATE.
 *
 * SVC-SEC-134's systemic root cause was that audit coverage rotted silently:
 * new mutation events shipped with no @OnEvent handler in MutationAuditConsumer
 * (the only durable-audit writer) and nothing failed CI. This spec closes that
 * hole. It takes every name in EVENT_NAMES, the only ones that the compiler lets
 * anyone emit (svc-083-02), and asserts each is a member of {handlers in
 * MutationAuditConsumer ∪ a documented explicit-skip allowlist}. When a new
 * mutation event ships without an audit decision, this test goes red.
 *
 * The allowlist below is the audit-scope contract: every entry is an event that
 * is deliberately NOT written to platform_audit_logs, with the reason. Adding an
 * event here is an explicit "this mutation does not need a durable audit row"
 * decision — make it consciously.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EVENT_NAMES } from '../../shared/events/eventNames.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = join(HERE, '..', '..'); // src/platform/eventControllers -> src
const CONSUMER = join(HERE, 'mutation-audit.consumer.ts');

function walk(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) walk(p, acc);
    else if (p.endsWith('.ts') && !/[.-]spec\.ts$/.test(p)) acc.push(p);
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

/** Source files that may emit: not the registry itself, and not the consumers, which only listen. */
function emitters(): string[] {
  return walk(SRC_ROOT).filter((f) => !f.endsWith('eventNames.ts') && !f.startsWith(HERE));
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
  'run.completed',
  'run.failed',
  'run.timed_out',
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
  'webhook.outbound.permanently_failed',
  'webhook.outbound.rate_limited',
  'pro_service_quote.webhook_failed',

  // Trigger polling scheduler — system-driven, high volume.
  'trigger.poll_scheduled',
  'trigger.poll_unscheduled',
  'trigger.message_stuck',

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
  'flow_todo_item.completed',
  'flow_todo_item.uncompleted',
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
  const emitted = new Set<string>(EVENT_NAMES);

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

  it('the registry has no stale entries: somebody names each of them', () => {
    const source = emitters()
      .map((f) => readFileSync(f, 'utf8'))
      .join('\n');
    expect(EVENT_NAMES.filter((name) => !source.includes(`'${name}'`))).toEqual([]);
  });

  it('every handler listens to an event that exists', () => {
    expect([...audited].filter((e) => !emitted.has(e))).toEqual([]);
  });

  it('nothing is emitted past the registry: only KFEventEmitterV2 has the emitter of Nest', () => {
    const users = emitters().filter((f) => /import \{[^}]*\bEventEmitter2\b[^}]*\} from '@nestjs\/event-emitter'/.test(readFileSync(f, 'utf8')));
    expect(users.map((f) => basename(f)).sort()).toEqual(['kfEventEmitterV2.service.ts', 'platformEventLog.listener.ts']); // the second one listens
  });

  it('sanity: there is a non-trivial set of events', () => {
    expect(emitted.size).toBeGreaterThan(100);
    expect(audited.size).toBeGreaterThan(80);
  });
});
