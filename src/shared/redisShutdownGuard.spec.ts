/**
 * Real ioredis clients against a real closed port: the defect lives in ioredis'
 * own state machine, so a fake client would only restate our assumptions about it.
 */
import net from 'node:net';
import { Redis } from 'ioredis';
import { forceDisconnectClient, isRedisReady } from './redisShutdownGuard.js';

async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Parked in reconnect backoff — the steady state of every svc client during an outage. */
async function clientInBackoff(): Promise<Redis> {
  const client = new Redis({ host: '127.0.0.1', port: await closedPort(), maxRetriesPerRequest: null, retryStrategy: () => 60_000 });
  client.on('error', () => undefined);
  await new Promise<void>((resolve) => client.once('reconnecting', () => resolve()));
  return client;
}

const settlesWithin = (p: Promise<unknown>, ms: number): Promise<string> =>
  Promise.race([
    p.then(
      () => 'resolved',
      (e: Error) => `rejected: ${e.message}`,
    ),
    new Promise<string>((resolve) => setTimeout(() => resolve('still pending'), ms)),
  ]);

describe('forceDisconnectClient', () => {
  it('ends a client in reconnect backoff and rejects the commands parked on it', async () => {
    const client = await clientInBackoff();
    expect(isRedisReady(client)).toBe(false);
    const parked = settlesWithin(client.get('x'), 1_000);

    forceDisconnectClient(client, 'TEST');

    expect(await parked).toBe('rejected: Connection is closed.');
    expect(client.status).toBe('end');
  });

  // Pins the ioredis behaviour the connect()/disconnect() pair works around. If
  // this goes red, ioredis fixed it and the workaround can go.
  it('CONTROL: a bare disconnect() leaves that client parked forever', async () => {
    const client = await clientInBackoff();
    const parked = settlesWithin(client.get('x'), 300);

    client.disconnect();

    expect(await parked).toBe('still pending');
    expect(client.status).toBe('reconnecting');
    forceDisconnectClient(client, 'TEST'); // cleanup
  });

  it('is safe to repeat on a client that has already ended', async () => {
    const client = await clientInBackoff();
    forceDisconnectClient(client, 'TEST');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(() => forceDisconnectClient(client, 'TEST')).not.toThrow();
    expect(client.status).toBe('end');
  });

  it('never throws, even when the client does', () => {
    const client = {
      status: 'ready',
      disconnect: () => {
        throw new Error('boom');
      },
    } as unknown as Redis;
    expect(() => forceDisconnectClient(client, 'TEST')).not.toThrow();
  });
});
