import { CostCalculatorService } from '../../assist/services/cost-calculator.service';
import { AssistModelRegistryService } from './assist-model-registry.service';

describe('AssistModelRegistryService', () => {
  it('returns curated list with display labels and prices', () => {
    const reg = new AssistModelRegistryService(new CostCalculatorService());
    const models = reg.list();
    expect(models.length).toBeGreaterThanOrEqual(3);
    const opus = models.find((m) => m.id === 'claude-opus-4-7');
    expect(opus).toEqual({
      id: 'claude-opus-4-7',
      label: expect.stringContaining('Opus'),
      inputPricePerMTok: '5.000000',
      outputPricePerMTok: '25.000000',
    });
  });
});
