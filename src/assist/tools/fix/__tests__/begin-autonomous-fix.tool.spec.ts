import { AssistToolNameENUM, PermissionENUM } from '@kineticflux/shared-dto';
import { beginAutonomousFixTool } from '../begin-autonomous-fix.tool.js';

describe('beginAutonomousFixTool', () => {
  it('is a confirm-gated FLOW_EXECUTE+FLOW_EDIT tool that returns started:true', async () => {
    expect(beginAutonomousFixTool.name).toBe(AssistToolNameENUM.BEGIN_AUTONOMOUS_FIX);
    expect(beginAutonomousFixTool.consequence).toBe('confirm');
    expect(beginAutonomousFixTool.requiredPermissions).toEqual([PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_EDIT]);
    expect(beginAutonomousFixTool.mcpReadOnly).toBe(false);
    const out = await beginAutonomousFixTool.handler({}, {} as never);
    expect(out).toEqual({ started: true });
  });

  it('confirmationSummary mentions the goal when supplied', () => {
    const s = beginAutonomousFixTool.confirmationSummary!({ goal: 'make the webhook pass' }, {} as never);
    expect(s.title).toMatch(/autonomously/i);
    expect(s.detail).toContain('make the webhook pass');
  });

  it('inputSchema rejects unknown keys and over-long goal', () => {
    expect(beginAutonomousFixTool.inputSchema.safeParse({ goal: 'x', extra: 1 }).success).toBe(false);
    expect(beginAutonomousFixTool.inputSchema.safeParse({ goal: 'a'.repeat(501) }).success).toBe(false);
    expect(beginAutonomousFixTool.inputSchema.safeParse({}).success).toBe(true);
  });
});
