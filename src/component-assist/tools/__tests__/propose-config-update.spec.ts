import { proposeConfigUpdateTool } from '../propose-config-update.tool.js';

describe('propose_config_update', () => {
  it('echoes patch + rationale (no transformation in handler)', async () => {
    const r = await proposeConfigUpdateTool.handler({ patch: { url: 'https://x.com' }, rationale: 'docs example' }, undefined as unknown as import('../../../assist/tools/types.js').AssistToolContext);
    expect(r).toEqual({ patch: { url: 'https://x.com' }, rationale: 'docs example' });
  });

  // svc-10-F7: assert the Zod inputSchema bounds — these were previously untested.
  describe('inputSchema validation', () => {
    it('rejects a rationale longer than 2000 chars', () => {
      const result = proposeConfigUpdateTool.inputSchema.safeParse({
        patch: { url: 'x' },
        rationale: 'a'.repeat(2001),
      });
      expect(result.success).toBe(false);
    });

    it('accepts a rationale of exactly 2000 chars', () => {
      const result = proposeConfigUpdateTool.inputSchema.safeParse({
        patch: { url: 'x' },
        rationale: 'a'.repeat(2000),
      });
      expect(result.success).toBe(true);
    });

    it('rejects an empty rationale (min 1)', () => {
      const result = proposeConfigUpdateTool.inputSchema.safeParse({
        patch: {},
        rationale: '',
      });
      expect(result.success).toBe(false);
    });

    it('rejects unknown top-level keys (strict schema)', () => {
      const result = proposeConfigUpdateTool.inputSchema.safeParse({
        patch: {},
        rationale: 'ok',
        unknownExtraKey: 'should be rejected',
      });
      expect(result.success).toBe(false);
    });

    it('accepts a valid minimal input', () => {
      const result = proposeConfigUpdateTool.inputSchema.safeParse({
        patch: { model: 'gpt-4o' },
        rationale: 'Updated model per user request',
      });
      expect(result.success).toBe(true);
    });
  });
});
