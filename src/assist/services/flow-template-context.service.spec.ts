// svc/src/assist/services/flow-template-context.service.spec.ts
import { FlowTemplateContextService } from './flow-template-context.service.js';

describe('FlowTemplateContextService', () => {
  const svc = new FlowTemplateContextService();

  function makeFlowsService(basedOnTemplateId: string | null) {
    return {
      getById: (_orgId: string, _flowId: string) => Promise.resolve({ basedOnTemplateId }),
    };
  }

  function makeTemplatesService(tpl: { name: string; aiSummary?: string | null; aiUsageNotes?: string | null } | null) {
    return {
      getById: (_orgId: string, _id: string) => Promise.resolve(tpl),
    };
  }

  it('returns empty string when flow has no template', async () => {
    const result = await svc.buildContext('org-1', 'flow-1', makeFlowsService(null), makeTemplatesService(null));
    expect(result).toBe('');
  });

  it('returns empty string when template is not found', async () => {
    const result = await svc.buildContext('org-1', 'flow-1', makeFlowsService('tpl-1'), makeTemplatesService(null));
    expect(result).toBe('');
  });

  it('includes template name and aiSummary in the context', async () => {
    const result = await svc.buildContext('org-1', 'flow-1', makeFlowsService('tpl-1'), makeTemplatesService({ name: 'My Template', aiSummary: 'Does X', aiUsageNotes: null }));
    expect(result).toContain('My Template');
    expect(result).toContain('Does X');
  });

  it('truncates aiUsageNotes to 2000 chars with ellipsis (#13f-svc)', async () => {
    const longNotes = 'A'.repeat(3000);
    const result = await svc.buildContext('org-1', 'flow-1', makeFlowsService('tpl-1'), makeTemplatesService({ name: 'T', aiSummary: null, aiUsageNotes: longNotes }));
    expect(result).toContain('Usage notes:');
    expect(result).not.toContain('A'.repeat(2001));
    expect(result).toContain('...');
    // Confirm the content is at most 2000 chars + '...' after the 'Usage notes:\n' prefix
    const notesSection = result.split('Usage notes:\n')[1];
    expect(notesSection).toBeDefined();
    expect(notesSection!.length).toBeLessThanOrEqual(2003); // 2000 + '...'
  });

  it('does not truncate aiUsageNotes when within the 2000-char cap', async () => {
    const shortNotes = 'B'.repeat(100);
    const result = await svc.buildContext('org-1', 'flow-1', makeFlowsService('tpl-1'), makeTemplatesService({ name: 'T', aiSummary: null, aiUsageNotes: shortNotes }));
    expect(result).toContain(shortNotes);
    expect(result).not.toContain('...');
  });
});
