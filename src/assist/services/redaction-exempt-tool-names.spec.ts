import { REDACTION_EXEMPT_TOOL_RESULTS } from './redaction-exempt-tool-names.js';
import { AssistToolNameENUM } from '@kineticflux/shared-dto';

describe('REDACTION_EXEMPT_TOOL_RESULTS', () => {
  it('includes get_credential_schema (schema metadata, no live secret values)', () => {
    expect(REDACTION_EXEMPT_TOOL_RESULTS.has(AssistToolNameENUM.GET_CREDENTIAL_SCHEMA)).toBe(true);
  });
  it('excludes create_connector_instance (result-adjacent tool that can echo VALUES)', () => {
    expect(REDACTION_EXEMPT_TOOL_RESULTS.has(AssistToolNameENUM.CREATE_CONNECTOR_INSTANCE)).toBe(false);
  });
  it('excludes test_credentials', () => {
    expect(REDACTION_EXEMPT_TOOL_RESULTS.has(AssistToolNameENUM.TEST_CREDENTIALS)).toBe(false);
  });
});
