import { Injectable, Logger } from '@nestjs/common';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import Handlebars from 'handlebars';

export interface EmailRenderResult {
  html: string;
  text: string;
}

/**
 * Loads pre-compiled HBS email templates (compiled from MJML at build time
 * via `npm run build:emails` — see `scripts/compile-mjml.js`) and renders
 * them with context data. Port of projulous-svc's `emailTemplate.service.ts`.
 */
@Injectable()
export class EmailTemplateService {
  private readonly logger = new Logger(EmailTemplateService.name);
  private readonly templateCache = new Map<string, HandlebarsTemplateDelegate>();
  private readonly templatesDir: string;

  constructor() {
    this.templatesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'templates');
  }

  /**
   * Render an email template with the given context data.
   * Returns both HTML and plain text versions.
   */
  render(templateName: string, context: Record<string, unknown>): EmailRenderResult {
    const template = this.getTemplate(templateName);

    const fullContext = {
      currentYear: new Date().getFullYear().toString(),
      ...context,
    };

    const html = template(fullContext);

    // Prefer an explicit plain-text alternative; otherwise derive one from the
    // rendered HTML so `text` is never silently empty (deliverability/spam-filter
    // hygiene). projulous's original only used `context.plainText`.
    const plainText = context.plainText;
    const text = typeof plainText === 'string' && plainText.length > 0 ? plainText : htmlToPlainText(html);

    return { html, text };
  }

  /**
   * Render a template and return raw HTML (useful for preview endpoints).
   */
  renderHtml(templateName: string, context: Record<string, unknown>): string {
    return this.render(templateName, context).html;
  }

  /**
   * Check if a template exists.
   */
  hasTemplate(templateName: string): boolean {
    const filePath = path.join(this.templatesDir, `${templateName}.hbs`);
    return fs.existsSync(filePath);
  }

  /**
   * List all available template names.
   */
  listTemplates(): string[] {
    if (!fs.existsSync(this.templatesDir)) return [];
    return fs
      .readdirSync(this.templatesDir)
      .filter((f) => f.endsWith('.hbs'))
      .map((f) => f.replace('.hbs', ''));
  }

  private getTemplate(templateName: string): HandlebarsTemplateDelegate {
    const cached = this.templateCache.get(templateName);
    if (cached) return cached;

    const filePath = path.join(this.templatesDir, `${templateName}.hbs`);

    if (!fs.existsSync(filePath)) {
      this.logger.warn(`Email template not found: ${templateName}. Falling back to plain text.`);
      const fallback = Handlebars.compile('');
      this.templateCache.set(templateName, fallback);
      return fallback;
    }

    const source = fs.readFileSync(filePath, 'utf8');
    const compiled = Handlebars.compile(source);
    this.templateCache.set(templateName, compiled);
    return compiled;
  }
}

/** Minimal, dependency-free HTML→text fallback: strip tags, collapse whitespace, decode common entities. */
function htmlToPlainText(html: string): string {
  return html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
