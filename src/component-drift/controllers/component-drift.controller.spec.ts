import { ComponentDriftController } from './component-drift.controller';

describe('ComponentDriftController', () => {
  it('delegates to the service with (orgId, flowId)', async () => {
    const svc = { computeDrift: jest.fn().mockResolvedValue({ flowVersionId: null, computedAt: 'X', drift: [] }) };
    const controller = new ComponentDriftController(svc as any);

    const out = await controller.computeDrift(
      '00000000-0000-0000-0000-000000000001',
      '00000000-0000-0000-0000-000000000010',
    );

    expect(svc.computeDrift).toHaveBeenCalledWith(
      '00000000-0000-0000-0000-000000000001',
      '00000000-0000-0000-0000-000000000010',
    );
    expect(out.drift).toEqual([]);
  });
});
