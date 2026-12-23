import { Logger } from '@nestjs/common';
import type { Flow, FlowVersion } from '@kineticflux/shared-dto';
import type { Repository } from 'typeorm';
import { VendorWebhookDeliveries } from './vendorWebhookDeliveries.service.js';
import type { WebhookDeliveryService } from './webhookDelivery.service.js';
import type { WebhookIgnoredEvents } from './webhookIgnoredEvents.service.js';

describe('VendorWebhookDeliveries.started', () => {
  it('an error while the run is noted is no error for the vendor, who would send the event again', async () => {
    const attachRunToClaim = jest.fn().mockRejectedValue(new Error('database down'));
    const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const deliveries = new VendorWebhookDeliveries({} as Repository<Flow>, {} as Repository<FlowVersion>, { attachRunToClaim } as unknown as WebhookDeliveryService, {} as WebhookIgnoredEvents);
    await expect(deliveries.started('claim-1', { startedAt: Date.now(), sourceIp: null, userAgent: null }, 'run-1')).resolves.toBeUndefined();
    expect(attachRunToClaim).toHaveBeenCalledWith('claim-1', 'run-1', expect.any(Number));
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('run-1'));
    logged.mockRestore();
  });
});
