import { PlatformLlmCredentialService } from './platform-llm-credential.service.js';
import { ConfigService } from '@nestjs/config';

function make(env: Record<string, string | undefined>) {
  return new PlatformLlmCredentialService({ get: (k: string) => env[k] } as unknown as ConfigService);
}

describe('PlatformLlmCredentialService', () => {
  it('resolves an anthropic api_key credential from the platform env', () => {
    const svc = make({ KF_TIER_ANTHROPIC_KEY: 'sk-ant-x' });
    expect(svc.resolveFor('anthropic')).toEqual({ kind: 'api_key', apiKey: 'sk-ant-x', baseUrl: null });
  });

  it('fails closed when the platform key is missing', () => {
    expect(() => make({}).resolveFor('anthropic')).toThrow(/KF platform key/i);
  });

  it('resolves a bedrock aws credential', () => {
    const svc = make({ KF_TIER_BEDROCK_REGION: 'us-east-1', KF_TIER_BEDROCK_ACCESS_KEY_ID: 'AK', KF_TIER_BEDROCK_SECRET_ACCESS_KEY: 'SK' });
    expect(svc.resolveFor('aws-bedrock')).toEqual({ kind: 'aws', region: 'us-east-1', accessKeyId: 'AK', secretAccessKey: 'SK' });
  });
});
