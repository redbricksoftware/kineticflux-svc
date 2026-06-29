import { ComponentDriftController } from './component-drift.controller.js';
import type { ComponentDriftService } from '../services/component-drift.service.js';

describe('ComponentDriftController', () => {
  it('delegates to computeReport with (orgId, flowId) and returns the report shape', async () => {
    const emptyDrift = { flowVersionId: null, computedAt: 'X', drift: [] };
    const svc = { computeReport: jest.fn().mockResolvedValue({ draft: emptyDrift, published: emptyDrift }) };
    const controller = new ComponentDriftController(svc as unknown as ComponentDriftService);

    const out = await controller.computeDrift('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000010');

    expect(svc.computeReport).toHaveBeenCalledWith('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000010');
    expect(out.draft.drift).toEqual([]);
    expect(out.published.drift).toEqual([]);
  });
});
