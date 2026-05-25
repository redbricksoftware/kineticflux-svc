// svc/src/agents/services/agentAuth.service.spec.ts
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { Agent, AgentStatusENUM } from '@kineticflux/shared-dto';
import { AgentAuthService, AgentContext } from './agentAuth.service';
import * as argon2 from 'argon2';

describe('AgentAuthService', () => {
  let svc: AgentAuthService;
  let mockManager: { find: jest.Mock };

  const makeAgent = (overrides: Partial<Agent> = {}): Agent =>
    ({
      agentId: 'a-1',
      organizationId: 'org-1',
      name: 'Test Agent',
      status: AgentStatusENUM.ACTIVE,
      sessionTokenHash: null,
      runsMaxConcurrent: 5,
      egressIpAllowlist: null,
      ...overrides,
    }) as Agent;

  beforeEach(async () => {
    mockManager = { find: jest.fn() };
    const module = await Test.createTestingModule({
      providers: [
        AgentAuthService,
        { provide: DataSource, useValue: { manager: mockManager } },
      ],
    }).compile();
    svc = module.get(AgentAuthService);
  });

  it('rejects an empty bearer', async () => {
    await expect(svc.verifyBearer('', '1.2.3.4')).rejects.toThrow(/invalid/i);
  });

  it('rejects when no agent matches', async () => {
    mockManager.find.mockResolvedValue([]);
    await expect(svc.verifyBearer('a'.repeat(64), '1.2.3.4')).rejects.toThrow();
  });

  it('rejects revoked agents', async () => {
    const token = 'b'.repeat(64);
    const hash = await argon2.hash(token, { type: argon2.argon2id });
    mockManager.find.mockResolvedValue([
      makeAgent({ status: AgentStatusENUM.REVOKED, sessionTokenHash: hash }),
    ]);
    await expect(svc.verifyBearer(token, '1.2.3.4')).rejects.toThrow(/revoked/i);
  });

  it('returns agent context on valid token', async () => {
    const token = 'c'.repeat(64);
    const hash = await argon2.hash(token, { type: argon2.argon2id });
    mockManager.find.mockResolvedValue([makeAgent({ sessionTokenHash: hash })]);
    const ctx = await svc.verifyBearer(token, '1.2.3.4');
    expect(ctx).toEqual(
      expect.objectContaining({ agentId: 'a-1', organizationId: 'org-1' }),
    );
  });

  it('caches positive results — second call skips DB', async () => {
    const token = 'd'.repeat(64);
    const hash = await argon2.hash(token, { type: argon2.argon2id });
    mockManager.find.mockResolvedValue([makeAgent({ sessionTokenHash: hash })]);
    await svc.verifyBearer(token, '1.2.3.4');
    await svc.verifyBearer(token, '1.2.3.4');
    expect(mockManager.find).toHaveBeenCalledTimes(1);
  });

  it('invalidates cache entry by agentId', async () => {
    const token = 'e'.repeat(64);
    const hash = await argon2.hash(token, { type: argon2.argon2id });
    mockManager.find.mockResolvedValue([makeAgent({ sessionTokenHash: hash })]);
    await svc.verifyBearer(token, '1.2.3.4');
    svc.invalidate('a-1');
    await svc.verifyBearer(token, '1.2.3.4');
    expect(mockManager.find).toHaveBeenCalledTimes(2);
  });

  it('enforces IP allowlist when set', async () => {
    const token = 'f'.repeat(64);
    const hash = await argon2.hash(token, { type: argon2.argon2id });
    mockManager.find.mockResolvedValue([
      makeAgent({ sessionTokenHash: hash, egressIpAllowlist: ['10.0.0.0/8'] }),
    ]);
    await expect(svc.verifyBearer(token, '8.8.8.8')).rejects.toThrow(/ip/i);
    await expect(svc.verifyBearer(token, '10.0.0.5')).resolves.toBeTruthy();
  });
});
