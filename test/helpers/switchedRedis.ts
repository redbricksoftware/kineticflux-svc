import { type AddressInfo, connect, createServer, type Server, type Socket } from 'node:net';

/** Redis behind a switch: `up`, `refusing` connections, or `silent` (accepts, never answers). */
export class SwitchedRedis {
  private mode: 'up' | 'refusing' | 'silent' = 'up';
  private readonly sockets = new Set<Socket>();
  private readonly server: Server;

  constructor(public target: URL) {
    this.server = createServer((client) => {
      this.track(client);
      if (this.mode === 'refusing') return void client.destroy();
      const upstream = this.track(connect(Number(this.target.port), this.target.hostname));
      client.on('data', (d) => this.mode === 'up' && upstream.write(d));
      upstream.on('data', (d) => this.mode === 'up' && client.write(d));
      client.on('close', () => upstream.destroy());
      upstream.on('close', () => client.destroy());
    });
  }

  async listen(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return `redis://127.0.0.1:${(this.server.address() as AddressInfo).port}${this.target.pathname}`;
  }

  set(mode: 'up' | 'refusing' | 'silent'): void {
    const wasSilent = this.mode === 'silent';
    this.mode = mode;
    if (mode === 'refusing' || wasSilent) for (const s of this.sockets) s.destroy();
  }

  close(): void {
    this.set('refusing');
    this.server.close();
  }

  private track(socket: Socket): Socket {
    this.sockets.add(socket);
    socket.on('error', () => undefined).on('close', () => this.sockets.delete(socket));
    return socket;
  }
}
