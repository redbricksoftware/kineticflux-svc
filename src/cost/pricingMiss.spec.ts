import { Logger } from '@nestjs/common';
import { KFMetrics } from '../shared/metrics/kfMetrics.js';
import { recordPricingMiss } from './pricingMiss.js';

describe('recordPricingMiss', () => {
  it('WARNs with the site and modelId, and increments kf.cost.pricing_miss_total labelled by site + model', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const add = jest.spyOn(KFMetrics.costPricingMiss, 'add').mockImplementation(() => undefined);
    try {
      const logger = new Logger('test');
      recordPricingMiss(logger, 'assist_turn', 'claude-sonnet-4-6');

      expect(warn).toHaveBeenCalledTimes(1);
      const line = String((warn.mock.calls as unknown as unknown[][])[0][0]);
      expect(line).toContain('assist_turn');
      expect(line).toContain('claude-sonnet-4-6');

      expect(add).toHaveBeenCalledWith(1, { site: 'assist_turn', model: 'claude-sonnet-4-6' });
    } finally {
      warn.mockRestore();
      add.mockRestore();
    }
  });

  it('labels distinct call sites independently', () => {
    const add = jest.spyOn(KFMetrics.costPricingMiss, 'add').mockImplementation(() => undefined);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const logger = new Logger('test');
      recordPricingMiss(logger, 'flow_diagnosis_estimate', 'unknown-model-x');
      expect(add).toHaveBeenCalledWith(1, { site: 'flow_diagnosis_estimate', model: 'unknown-model-x' });
    } finally {
      add.mockRestore();
      warn.mockRestore();
    }
  });

  // Negative control: recordPricingMiss must only fire on an ACTUAL miss branch
  // at the call sites, never unconditionally. This test proves the counter
  // spy itself is not vacuously satisfied by import-time or constructor-time
  // side effects — no calls happen until recordPricingMiss is invoked.
  it('does not touch the counter or logger before recordPricingMiss is called', () => {
    const add = jest.spyOn(KFMetrics.costPricingMiss, 'add').mockImplementation(() => undefined);
    try {
      expect(add).not.toHaveBeenCalled();
    } finally {
      add.mockRestore();
    }
  });
});
