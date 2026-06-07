import { resolveAutonomyCaps, assessSelfDrivenRuns, isOverAutonomyCap, DEFAULT_AUTONOMY_CAPS } from './assist-autonomy-caps.js';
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
