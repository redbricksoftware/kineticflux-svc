// svc/src/assist/services/flow-template-context.service.ts
import { Injectable } from '@nestjs/common';

@Injectable()
export class FlowTemplateContextService {
  /**
   * Returns a system-prompt-ready string for the template a flow was based on,
   * or an empty string if the flow was not based on a template (or the template
   * has no AI metadata).
   */
  async buildContext(
    orgId: string,
    flowId: string,
    flowsService: { getById: (orgId: string, flowId: string) => Promise<{ basedOnTemplateId?: string | null }> },
    templatesService: { getById: (orgId: string, templateId: string) => Promise<{ name: string; aiSummary?: string | null; aiUsageNotes?: string | null } | null> },
  ): Promise<string> {
    const flow = await flowsService.getById(orgId, flowId);
    if (!flow.basedOnTemplateId) return '';
    const tpl = await templatesService.getById(orgId, flow.basedOnTemplateId);
    if (!tpl) return '';
    const parts: string[] = [];
    parts.push(`Template: ${tpl.name}`);
    if (tpl.aiSummary) parts.push(`Summary: ${tpl.aiSummary}`);
    if (tpl.aiUsageNotes) {
      const AI_USAGE_NOTES_MAX = 2000;
      const notes = tpl.aiUsageNotes.length > AI_USAGE_NOTES_MAX ? `${tpl.aiUsageNotes.slice(0, AI_USAGE_NOTES_MAX)}...` : tpl.aiUsageNotes;
      parts.push(`Usage notes:\n${notes}`);
    }
    return parts.join('\n');
  }
}
