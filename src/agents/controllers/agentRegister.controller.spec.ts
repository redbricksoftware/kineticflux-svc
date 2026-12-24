import { BadRequestException } from '@nestjs/common';
import type { AgentsService } from '../services/agents.service.js';
import { AgentRegisterController } from './agentRegister.controller.js';

describe('AgentRegisterController', () => {
  it('refuses a key that nobody holds, before the token is used up (svc-1016-02)', () => {
    const register = jest.fn();
    const controller = new AgentRegisterController({ register } as unknown as AgentsService);
    const dto = { agentId: 'a', registrationToken: 't' } as never;
    expect(() => controller.register(dto, { ip: '' } as never, Buffer.alloc(32).toString('base64url'))).toThrow(BadRequestException);
    expect(register).not.toHaveBeenCalled();
    void controller.register(dto, { ip: '' } as never, Buffer.alloc(32, 7).toString('base64url'));
    expect(register).toHaveBeenCalledTimes(1);
  });
});
