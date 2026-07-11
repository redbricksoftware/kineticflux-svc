import { EmailTemplateService } from './emailTemplate.service.js';

describe('EmailTemplateService', () => {
  let svc: EmailTemplateService;

  beforeEach(() => {
    svc = new EmailTemplateService();
  });

  describe('render', () => {
    it('renders credit-threshold with non-empty html containing the org name + credit numbers', () => {
      const { html } = svc.render('credit-threshold', {
        orgName: 'Acme Corp',
        periodKey: '2026-07',
        percent: 80,
        spentCredits: '80',
        allotmentCredits: '100',
      });
      expect(html.length).toBeGreaterThan(0);
      expect(html).toContain('Acme Corp');
      expect(html).toContain('80');
      expect(html).toContain('100');
    });

    it('renders credit-cutoff with the org name + credit numbers', () => {
      const { html } = svc.render('credit-cutoff', {
        orgName: 'Acme Corp',
        periodKey: '2026-07',
        spentCredits: '100',
        allotmentCredits: '100',
      });
      expect(html).toContain('Acme Corp');
      expect(html).toContain('Credits exhausted');
    });

    it('renders credit-overage with the org name + overage number', () => {
      const { html } = svc.render('credit-overage', {
        orgName: 'Acme Corp',
        periodKey: '2026-07',
        spentCredits: '130',
        allotmentCredits: '100',
        overageCredits: '30',
      });
      expect(html).toContain('Acme Corp');
      expect(html).toContain('30');
    });

    it('injects currentYear into the shared footer', () => {
      const { html } = svc.render('credit-threshold', { orgName: 'Acme', periodKey: '2026-07' });
      expect(html).toContain(String(new Date().getFullYear()));
    });

    it('conditionally renders the CTA button only when manageUrl is provided', () => {
      const withUrl = svc.render('credit-threshold', { orgName: 'Acme', periodKey: '2026-07', manageUrl: 'https://app.kineticflux.com/billing' });
      expect(withUrl.html).toContain('https://app.kineticflux.com/billing');

      const withoutUrl = svc.render('credit-threshold', { orgName: 'Acme', periodKey: '2026-07' });
      expect(withoutUrl.html).not.toContain('Review usage');
    });

    it('uses an explicit plainText context field for `text` when provided', () => {
      const { text } = svc.render('credit-threshold', { orgName: 'Acme', periodKey: '2026-07', plainText: 'plain text body' });
      expect(text).toBe('plain text body');
    });

    it('derives `text` from the rendered html when plainText is not provided', () => {
      const { text } = svc.render('credit-threshold', { orgName: 'Acme Corp', periodKey: '2026-07', percent: 80, spentCredits: '80', allotmentCredits: '100' });
      expect(text.length).toBeGreaterThan(0);
      expect(text).toContain('Acme Corp');
      expect(text).not.toContain('<');
    });

    it('falls back to an empty compiled template for an unknown template name', () => {
      const { html } = svc.render('does-not-exist', { orgName: 'Acme' });
      expect(html).toBe('');
    });

    it('HTML-escapes interpolated context values (Handlebars double-stache auto-escaping — regression pin, not a grep)', () => {
      const { html } = svc.render('credit-threshold', { orgName: '<b>&Co</b>', periodKey: '2026-07' });
      expect(html).toContain('&lt;b&gt;');
      expect(html).not.toContain('<b>&Co</b>');
    });
  });

  describe('hasTemplate / listTemplates', () => {
    it('hasTemplate is true for a real template and false for an unknown one', () => {
      expect(svc.hasTemplate('credit-threshold')).toBe(true);
      expect(svc.hasTemplate('nope')).toBe(false);
    });

    it('listTemplates includes all three credit templates', () => {
      const names = svc.listTemplates();
      expect(names).toEqual(expect.arrayContaining(['credit-threshold', 'credit-cutoff', 'credit-overage']));
    });
  });
});
