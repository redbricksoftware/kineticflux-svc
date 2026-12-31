import { Test } from '@nestjs/testing';
import { CredentialSchemaController } from './credentialSchema.controller.js';
import { ConnectorRegistryService } from '../services/connectorRegistry.service.js';
import { ProbeClientService } from '../services/probeClient.service.js';
import { CredentialSsrfGuardService } from '../services/credentialSsrfGuard.service.js';

describe('CredentialSchemaController', () => {
  let ctl: CredentialSchemaController;

  beforeEach(async () => {
    const m = await Test.createTestingModule({
      controllers: [CredentialSchemaController],
      // CredentialSsrfGuardService is a ConnectorRegistryService dependency
      // (CONNREG-1-1) — schema reads never reach it, but Nest still resolves it.
      providers: [ConnectorRegistryService, CredentialSsrfGuardService, ProbeClientService],
    }).compile();
    ctl = m.get(CredentialSchemaController);
  });

  it('GET returns the ADP schema', () => {
    const result = ctl.get('adp');
    expect(result.vendor).toBe('adp');
    expect(result.testable).toBe(true);
    expect(result.fields.length).toBeGreaterThan(0);
  });

  it('GET throws NotFound for unknown vendor', () => {
    expect(() => ctl.get('made-up')).toThrow(/no credential schema/i);
  });
});
