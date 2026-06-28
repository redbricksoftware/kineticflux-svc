import { rewriteRefsInConfigValue } from '../rewrite-refs.js';

const map = new Map<string, string>([
  ['trigger', '019f0e1d-aaaa-aaaa-aaaa-aaaaaaaaaaaa'],
  ['n1', '019f0e1d-bbbb-bbbb-bbbb-bbbbbbbbbbbb'],
]);

describe('rewriteRefsInConfigValue', () => {
  it('rewrites a leading ref token inside a template to its uuid', () => {
    expect(rewriteRefsInConfigValue('Name: {{trigger.output_data.worker.name}}', map)).toBe(
      'Name: {{019f0e1d-aaaa-aaaa-aaaa-aaaaaaaaaaaa.output_data.worker.name}}',
    );
  });

  it('rewrites multiple refs in one string and preserves surrounding text', () => {
    expect(rewriteRefsInConfigValue('{{trigger.a}} then {{n1.b}}', map)).toBe(
      '{{019f0e1d-aaaa-aaaa-aaaa-aaaaaaaaaaaa.a}} then {{019f0e1d-bbbb-bbbb-bbbb-bbbbbbbbbbbb.b}}',
    );
  });

  it('leaves unknown refs and non-template strings unchanged', () => {
    expect(rewriteRefsInConfigValue('{{other.x}}', map)).toBe('{{other.x}}');
    expect(rewriteRefsInConfigValue('plain text, no braces', map)).toBe('plain text, no braces');
  });

  it('does not rewrite a ref name appearing only in a default filter arg', () => {
    // 'trigger' inside default('trigger') is a literal arg, not the node ref.
    expect(rewriteRefsInConfigValue("{{n1.a | default('trigger')}}", map)).toBe(
      "{{019f0e1d-bbbb-bbbb-bbbb-bbbbbbbbbbbb.a | default('trigger')}}",
    );
  });

  it('recurses into nested objects and arrays', () => {
    const out = rewriteRefsInConfigValue({ blocks: [{ text: '{{trigger.a}}' }], n: 5 }, map);
    expect(out).toEqual({ blocks: [{ text: '{{019f0e1d-aaaa-aaaa-aaaa-aaaaaaaaaaaa.a}}' }], n: 5 });
  });

  it('leaves a malformed template string untouched', () => {
    expect(rewriteRefsInConfigValue('{{trigger.', map)).toBe('{{trigger.');
  });
});
