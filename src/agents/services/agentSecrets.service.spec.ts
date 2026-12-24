import { BadRequestException } from '@nestjs/common';
import { AgentStatusENUM } from '@kineticflux/shared-dto';
import type { AgentProof } from '@kineticflux/shared-dto/agents/agentSecrets';
import { HpkeAgentReplySealer } from './agentReplySealer.service.js';
import { AgentSecretsService } from './agentSecrets.service.js';

/** The whole of it is in test/agentSecrets.e2e-spec.ts. */
describe('AgentSecretsService: a one-time key that nothing can be encrypted for (svc-1016-03)', () => {
  const agent = { agentId: 'agent', organizationId: 'org' };
  const proof: AgentProof = { attempt: 1, nonce: 'n', signature: 's', replyKey: Buffer.alloc(32).toString('base64url') };
  const read = jest.fn().mockResolvedValue({ secrets: {}, token: 'secret' });
  const service = new AgentSecretsService({} as never, {} as never, {} as never, {} as never, { resolveSecretsForRun: read } as never, new HpkeAgentReplySealer(), {} as never, {} as never);
  // Everything else is in order.
  Object.assign(service, {
    accept: () => Promise.resolve(),
    stateOf: () => Promise.resolve({ name: 'a', status: AgentStatusENUM.ACTIVE, publicKey: 'key', enabled: true }),
    secretOfConnection: () => Promise.resolve('ref'),
    assertNotStopped: () => Promise.resolve(),
    assertAllowed: () => Promise.resolve(),
    graphOf: () => Promise.resolve({ nodes: [], edges: [] }),
  });

  it.each([
    ['saved secrets', () => service.deliver('run', agent as never, proof, '')],
    ['the credentials of a connection', () => service.connectionCredentials('run', agent as never, 'connection', proof, '', read)],
  ])('is refused before %s are read', async (_name, ask) => {
    await expect(ask()).rejects.toBeInstanceOf(BadRequestException);
    expect(read).not.toHaveBeenCalled();
  });
});
