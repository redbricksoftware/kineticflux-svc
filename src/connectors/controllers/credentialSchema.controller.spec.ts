import { Test } from '@nestjs/testing';
import { CredentialSchemaController } from './credentialSchema.controller';
import { CredentialSchemaService } from '../services/credentialSchema.service';

describe('CredentialSchemaController', () => {
  let ctl: CredentialSchemaController;

  beforeEach(async () => {
    const m = await Test.createTestingModule({
      controllers: [CredentialSchemaController],
      providers: [CredentialSchemaService],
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
