import { NotFoundException } from '@nestjs/common';
import { guardAssistOrgScope } from './guard-assist-org-scope.js';

describe('guardAssistOrgScope', () => {
  it('returns silently when actor and target orgs match', () => {
    expect(() => guardAssistOrgScope('org-a', 'org-a')).not.toThrow();
  });

  it('throws NotFoundException (not Forbidden) on mismatch', () => {
    expect(() => guardAssistOrgScope('org-a', 'org-b')).toThrow(NotFoundException);
  });

  it('treats empty/undefined target as a mismatch', () => {
    expect(() => guardAssistOrgScope('org-a', '')).toThrow(NotFoundException);
    // @ts-expect-error — runtime check for caller mistake
    expect(() => guardAssistOrgScope('org-a', undefined)).toThrow(NotFoundException);
  });
});
