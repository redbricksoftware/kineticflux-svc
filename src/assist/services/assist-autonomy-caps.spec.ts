import { resolveAutonomyCaps, assessSelfDrivenRuns, isOverAutonomyCap, DEFAULT_AUTONOMY_CAPS, isAutonomousFixConsentActive, isSafeAutoApplyFix } from './assist-autonomy-caps.js';
import { AssistMessageRoleENUM, AssistToolNameENUM } from '@kineticflux/shared-dto';
import type { AssistMessageBlock } from '@kineticflux/shared-dto';
import type { AssistMessage } from '../entities/assist-message.entity.js';

describe('autonomy caps', () => {
  it('exposes resolved defaults', () => {
    expect(resolveAutonomyCaps()).toEqual(DEFAULT_AUTONOMY_CAPS);
    expect(DEFAULT_AUTONOMY_CAPS.maxSelfDrivenRuns).toBe(3);
  });
});

function assistMsg(blocks: unknown[], createdAt: Date): AssistMessage {
  return { role: AssistMessageRoleENUM.ASSISTANT, blocks, createdAt } as unknown as AssistMessage;
}
function userMsg(): AssistMessage {
  return { role: AssistMessageRoleENUM.USER, blocks: [{ kind: 'text', text: 'hi' }], createdAt: new Date() } as unknown as AssistMessage;
}
const testRunBlock: AssistMessageBlock = { kind: 'tool-call', callId: 'c', toolName: AssistToolNameENUM.RUN_FLOW, args: { mode: 'test' } };
const prodRunBlock: AssistMessageBlock = { kind: 'tool-call', callId: 'c', toolName: AssistToolNameENUM.RUN_FLOW, args: { mode: 'prod' } };

describe('assessSelfDrivenRuns', () => {
  it('counts test run_flow calls since the last USER message', () => {
    const now = 10_000;
    const history = [userMsg(), assistMsg([testRunBlock], new Date(1_000)), assistMsg([testRunBlock], new Date(3_000))];
    const a = assessSelfDrivenRuns(history, [], now);
    expect(a.count).toBe(2);
    expect(a.elapsedMs).toBe(9_000);
  });
  it('resets at the most recent USER message', () => {
    const history = [assistMsg([testRunBlock], new Date(1_000)), userMsg(), assistMsg([testRunBlock], new Date(5_000))];
    expect(assessSelfDrivenRuns(history, [], 9_000).count).toBe(1);
  });
  it('ignores prod runs and counts current-turn blocks', () => {
    const history = [userMsg(), assistMsg([prodRunBlock], new Date(1_000))];
    const a = assessSelfDrivenRuns(history, [testRunBlock], 5_000);
    expect(a.count).toBe(1);
  });
  it('treats a default (no mode) run_flow as test', () => {
    const block: AssistMessageBlock = { kind: 'tool-call', callId: 'c', toolName: AssistToolNameENUM.RUN_FLOW, args: {} };
    expect(assessSelfDrivenRuns([userMsg(), assistMsg([block], new Date(1))], [], 5).count).toBe(1);
  });

  // SVC-SEC-171: the org-surface run_flow_by_id must count toward the SAME self-driven-run
  // cap — it previously escaped the count entirely, letting one turn fire up to
  // MAX_DISPATCH_LOOPS unconfirmed real executions on any org flow.
  it('counts test run_flow_by_id (org surface) toward the cap', () => {
    const byIdBlock: AssistMessageBlock = { kind: 'tool-call', callId: 'c', toolName: AssistToolNameENUM.RUN_FLOW_BY_ID, args: { mode: 'test' } };
    const a = assessSelfDrivenRuns([userMsg(), assistMsg([byIdBlock, testRunBlock], new Date(1))], [byIdBlock], 5);
    expect(a.count).toBe(3); // 2 in history (run_flow_by_id + run_flow) + 1 current-turn run_flow_by_id
  });
  it('treats a default (no mode) run_flow_by_id as test', () => {
    const block: AssistMessageBlock = { kind: 'tool-call', callId: 'c', toolName: AssistToolNameENUM.RUN_FLOW_BY_ID, args: {} };
    expect(assessSelfDrivenRuns([userMsg(), assistMsg([block], new Date(1))], [], 5).count).toBe(1);
  });
  it('ignores prod run_flow_by_id (gated by the confirmation card, not this cap)', () => {
    const block: AssistMessageBlock = { kind: 'tool-call', callId: 'c', toolName: AssistToolNameENUM.RUN_FLOW_BY_ID, args: { mode: 'prod' } };
    expect(assessSelfDrivenRuns([userMsg(), assistMsg([block], new Date(1))], [], 5).count).toBe(0);
  });
});

describe('isOverAutonomyCap', () => {
  it('is over when count exceeds maxSelfDrivenRuns (count includes the in-flight run)', () => {
    expect(isOverAutonomyCap({ count: DEFAULT_AUTONOMY_CAPS.maxSelfDrivenRuns + 1, elapsedMs: 0 }, DEFAULT_AUTONOMY_CAPS)).toBe(true);
    expect(isOverAutonomyCap({ count: DEFAULT_AUTONOMY_CAPS.maxSelfDrivenRuns, elapsedMs: 0 }, DEFAULT_AUTONOMY_CAPS)).toBe(false);
  });
  it('is over when elapsed exceeds the wall-clock cap', () => {
    expect(isOverAutonomyCap({ count: 0, elapsedMs: DEFAULT_AUTONOMY_CAPS.maxLoopWallClockMs + 1 }, DEFAULT_AUTONOMY_CAPS)).toBe(true);
  });
});

const asstMsg = (blocks: unknown[]) => ({ role: AssistMessageRoleENUM.ASSISTANT, blocks, createdAt: new Date() }) as never;
const userMsg2 = (text: string) => ({ role: AssistMessageRoleENUM.USER, blocks: [{ kind: 'text', text }], createdAt: new Date() }) as never;
const toolMsg = (blocks: unknown[]) => ({ role: AssistMessageRoleENUM.TOOL, blocks, createdAt: new Date() }) as never;
const call = (id: string, toolName: AssistToolNameENUM) => ({ kind: 'tool-call' as const, callId: id, toolName, args: {} });
const result2 = (id: string, res: unknown) => ({ kind: 'tool-result' as const, callId: id, result: res });

describe('isAutonomousFixConsentActive', () => {
  it('false when no begin_autonomous_fix in window', () => {
    expect(isAutonomousFixConsentActive([userMsg2('hi')], [])).toBe(false);
  });
  it('true when a confirmed begin_autonomous_fix (started:true) is in the window', () => {
    const history = [
      userMsg2('fix it autonomously'),
      asstMsg([call('c1', AssistToolNameENUM.BEGIN_AUTONOMOUS_FIX), { kind: 'confirmation-required', callId: 'c1', toolName: 'begin_autonomous_fix', summary: { title: '', detail: '' } }]),
      toolMsg([{ kind: 'form-submission', callId: 'c1', values: { __confirmation: true, confirmed: true } }]),
    ];
    expect(isAutonomousFixConsentActive(history, [result2('c1', { started: true })])).toBe(true);
  });
  it('false when the consent was declined (declined:true)', () => {
    const history = [
      userMsg2('fix it autonomously'),
      asstMsg([call('c1', AssistToolNameENUM.BEGIN_AUTONOMOUS_FIX)]),
      toolMsg([{ kind: 'form-submission', callId: 'c1', values: { __confirmation: true, confirmed: false } }]),
      asstMsg([result2('c1', { declined: true })]),
    ];
    expect(isAutonomousFixConsentActive(history, [])).toBe(false);
  });
  it('resets on a fresh USER message after consent', () => {
    const history = [asstMsg([call('c1', AssistToolNameENUM.BEGIN_AUTONOMOUS_FIX), result2('c1', { started: true })]), userMsg2('actually, stop')];
    expect(isAutonomousFixConsentActive(history, [])).toBe(false);
  });
  it('false for an orphan started:true result whose callId matches no begin_autonomous_fix tool-call (no fabricated consent)', () => {
    const history = [
      userMsg2('hi'),
      // a started:true tool-result with a callId that has NO corresponding
      // begin_autonomous_fix tool-call in the window must NOT grant consent.
      asstMsg([result2('orphan-call', { started: true })]),
    ];
    expect(isAutonomousFixConsentActive(history, [])).toBe(false);
  });
});

describe('isSafeAutoApplyFix', () => {
  it('true when every change is set_field', () => {
    expect(isSafeAutoApplyFix({ rationale: 'x', changes: [{ kind: 'set_field', vertexId: 'v', fieldName: 'f', value: 1 }] })).toBe(true);
  });
  it('false when any change is a non-set_field kind', () => {
    expect(isSafeAutoApplyFix({ rationale: 'x', changes: [{ kind: 'add_edge' } as never] })).toBe(false);
  });
});

describe('resolveAutonomyCaps(overrides)', () => {
  it('returns defaults with no overrides', () => {
    expect(resolveAutonomyCaps()).toEqual({ maxSelfDrivenRuns: 3, maxLoopWallClockMs: 120_000 });
  });
  it('applies + clamps overrides', () => {
    expect(resolveAutonomyCaps({ maxSelfDrivenRuns: 7, maxLoopWallClockMs: 180_000 })).toEqual({ maxSelfDrivenRuns: 7, maxLoopWallClockMs: 180_000 });
    expect(resolveAutonomyCaps({ maxSelfDrivenRuns: 99, maxLoopWallClockMs: 1 })).toEqual({ maxSelfDrivenRuns: 10, maxLoopWallClockMs: 30_000 });
  });
  it('falls back per-field on null/undefined', () => {
    expect(resolveAutonomyCaps({ maxSelfDrivenRuns: null, maxLoopWallClockMs: 90_000 })).toEqual({ maxSelfDrivenRuns: 3, maxLoopWallClockMs: 90_000 });
  });
});
