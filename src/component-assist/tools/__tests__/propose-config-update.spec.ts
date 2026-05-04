import { proposeConfigUpdateTool } from '../propose-config-update.tool';

describe('propose_config_update', () => {
  it('echoes patch + rationale (no transformation in handler)', async () => {
    const r = await proposeConfigUpdateTool.handler(
      { patch: { url: 'https://x.com' }, rationale: 'docs example' },
      undefined as never,
    );
    expect(r).toEqual({ patch: { url: 'https://x.com' }, rationale: 'docs example' });
  });
});
