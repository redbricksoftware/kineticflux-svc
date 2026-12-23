import { type ExecutionContext, Logger, UnauthorizedException } from '@nestjs/common';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { NotifyInternalGuard } from '../../notifications-center/guards/notify-internal.guard.js';
import { InternalRunnerGuard } from './internal-runner.guard.js';

const CURRENT = 'the-token-of-today';
const PREVIOUS = 'the-token-before-this-one';
const PATH = '/internal/something';

/** A request with one token as bearer and another, or the same, for the signature. */
function request(bearer: string, signedWith = bearer): ExecutionContext {
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = randomUUID();
  const signature = createHmac('sha256', signedWith)
    .update(`POST\n${PATH}\n${ts}\n${nonce}\n${createHash('sha256').update('').digest('hex')}`)
    .digest('hex');
  const headers = { authorization: `Bearer ${bearer}`, 'x-internal-signature': signature, 'x-internal-timestamp': ts, 'x-internal-nonce': nonce, 'x-internal-sig-version': '2' };
  return { switchToHttp: () => ({ getRequest: () => ({ headers, method: 'POST', url: PATH, ip: '10.0.0.5' }) }) } as unknown as ExecutionContext;
}

describe.each([
  ['SVC_INTERNAL_TOKEN', InternalRunnerGuard],
  ['NOTIFY_INTERNAL_TOKEN', NotifyInternalGuard],
])('%s while it is being changed (006-03)', (name, Guard) => {
  let guard: InternalRunnerGuard | NotifyInternalGuard;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    process.env[name] = CURRENT;
    process.env[`${name}_PREVIOUS`] = PREVIOUS;
    guard = new Guard({ set: jest.fn().mockResolvedValue('OK') } as never);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    delete process.env[name];
    delete process.env[`${name}_PREVIOUS`];
    jest.restoreAllMocks();
  });

  it('takes the new token without a word', async () => {
    await expect(guard.canActivate(request(CURRENT))).resolves.toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('takes the previous token too, and warns at most once a minute, never with the token', async () => {
    const start = Date.now();
    await expect(guard.canActivate(request(PREVIOUS))).resolves.toBe(true);
    await expect(guard.canActivate(request(PREVIOUS))).resolves.toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${name}_PREVIOUS`));
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining(PREVIOUS));
    jest.spyOn(Date, 'now').mockReturnValue(start + 61_000);
    await expect(guard.canActivate(request(PREVIOUS))).resolves.toBe(true);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['the previous token signed with the new one', PREVIOUS, CURRENT],
    ['the new token signed with the previous one', CURRENT, PREVIOUS],
    ['a third token', 'something-else-altogether', 'something-else-altogether'],
  ])('refuses %s', async (_what, bearer, signedWith) => {
    await expect(guard.canActivate(request(bearer, signedWith))).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it.each([undefined, '', '  '])('refuses the previous token once it is gone (%p)', async (value) => {
    if (value === undefined) delete process.env[`${name}_PREVIOUS`];
    else process.env[`${name}_PREVIOUS`] = value;
    await expect(guard.canActivate(request(PREVIOUS))).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('does not run on the previous token alone', async () => {
    delete process.env[name];
    await expect(guard.canActivate(request(PREVIOUS))).rejects.toThrow('Internal endpoint not configured');
  });
});
