import { jest } from '@jest/globals';
import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';
import { Callers, type TokenChecks } from './callers.js';

const SECRET = 'a-secret-only-for-this-test';
const session = (options = {}) => new JwtService({}).sign({ sub: 'u1' }, { secret: SECRET, ...options });

describe('Callers', () => {
  const agentId = jest.fn<TokenChecks['agentId']>();
  const mcpSubject = jest.fn<TokenChecks['mcpSubject']>();
  const callers = new Callers({ accessTokenSecret: SECRET, agentId, mcpSubject });
  const of = (path: string, token?: string) => callers.of({ headers: token === undefined ? {} : { authorization: `Bearer ${token}` }, ip: '10.0.0.1' } as unknown as Request, path);
  const before = process.env.SVC_INTERNAL_TOKEN;

  beforeEach(() => {
    process.env.SVC_INTERNAL_TOKEN = 'the-token-of-the-runner';
    agentId.mockReset().mockResolvedValue('a1');
    mcpSubject.mockReset().mockRejectedValue(new Error('not one of ours'));
  });
  afterAll(() => {
    if (before === undefined) delete process.env.SVC_INTERNAL_TOKEN;
    else process.env.SVC_INTERNAL_TOKEN = before;
  });

  it('knows a user by a valid session token only', async () => {
    expect(await of('/flows', session())).toEqual({ kind: 'user', id: 'u1' });
    expect(await of('/flows')).toBeNull();
    expect(await of('/flows', 'x')).toBeNull();
    expect(await of('/flows', session({ expiresIn: -10 }))).toBeNull();
    expect(await of('/flows', session({ secret: 'another-secret' }))).toBeNull();
  });

  it('knows a runner by its token, on internal routes only', async () => {
    expect(await of('/internal/x', 'the-token-of-the-runner')).toMatchObject({ kind: 'machine', isUnlimited: true });
    expect(await of('/internal/x', 'another')).toBeNull();
    expect(await of('/internal/x', session())).toBeNull();
    expect(await of('/flows', 'the-token-of-the-runner')).toBeNull();
    delete process.env.SVC_INTERNAL_TOKEN;
    expect(await of('/internal/x', '')).toBeNull();
  });

  it('knows an agent, and passes on a failure that is not about the token', async () => {
    expect(await of('/agent/jobs', 'token')).toEqual({ kind: 'machine', id: 'a1' });
    agentId.mockRejectedValueOnce(new UnauthorizedException());
    expect(await of('/agent/jobs', 'token')).toBeNull();
    agentId.mockRejectedValueOnce(new ServiceUnavailableException());
    await expect(of('/agent/jobs', 'token')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('knows the client of an MCP server, on the path of one only', async () => {
    mcpSubject.mockResolvedValue('u2');
    expect(await of('/organizations/o/mcp/tools', 'token')).toEqual({ kind: 'user', id: 'u2' });
    expect(await of('/organizations/o/flows', 'token')).toBeNull();
  });
});
