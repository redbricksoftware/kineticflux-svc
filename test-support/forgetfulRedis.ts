import net from 'node:net';
import type { AddressInfo } from 'node:net';

/** Speaks RESP3. Runs every command, and keeps the answer to itself while `mute` says so. */
export class ForgetfulRedis {
  readonly ran: string[][] = [];
  mute: (command: string[]) => boolean = () => false;
  /** Which connections (from 1) are to a server that is a replica: it refuses writes. */
  isReplica: (connection: number) => boolean = () => false;
  /** Takes connections and closes them again, like the port of a container that is starting. */
  flapping = false;
  connections = 0;
  private readonly sockets = new Set<net.Socket>();
  private readonly server = net.createServer((socket) => {
    const connection = ++this.connections;
    this.sockets.add(socket);
    const flaps = this.flapping;
    if (flaps) setTimeout(() => socket.destroy(), 20);
    let rest = '';
    let silent = false;
    socket.on('error', () => undefined).on('close', () => this.sockets.delete(socket));
    socket.on('data', (data) => {
      rest += data.toString();
      for (let c = this.next(rest); c; c = this.next(rest)) {
        rest = c.rest;
        this.ran.push(c.args);
        silent ||= flaps || this.mute(c.args);
        const refuses = /^(set|incr|del|eval|xadd)$/i.test(c.args[0] ?? '') && this.isReplica(connection);
        if (!silent) socket.write(refuses ? "-READONLY You can't write against a read only replica.\r\n" : this.reply(c.args));
      }
    });
  });

  async listen(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return `redis://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  dropConnections(): void {
    for (const s of this.sockets) s.destroy();
  }
  async close(): Promise<void> {
    this.dropConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }
  times(name: string): number {
    return this.ran.filter(([n]) => n?.toLowerCase() === name).length;
  }

  private next(input: string): { args: string[]; rest: string } | null {
    const head = /^\*(\d+)\r\n/.exec(input);
    if (!head) return null;
    let at = head[0].length;
    const args: string[] = [];
    for (let i = 0; i < Number(head[1]); i++) {
      const size = /^\$(\d+)\r\n/.exec(input.slice(at, at + 20));
      if (!size || input.length < at + size[0].length + Number(size[1]) + 2) return null;
      at += size[0].length;
      args.push(input.slice(at, at + Number(size[1])));
      at += Number(size[1]) + 2;
    }
    return { args, rest: input.slice(at) };
  }
  private reply([name = '']: string[]): string {
    if (name.toLowerCase() === 'info') return '$33\r\nredis_version:7.2.0\r\nloading:0\r\nx:1\r\n'.replace('$33', '$' + 'redis_version:7.2.0\r\nloading:0\r\nx:1'.length);
    if (/^hello$/i.test(name)) return '%1\r\n$5\r\nproto\r\n:3\r\n';
    if (/^subscribe$/i.test(name)) return '>3\r\n$9\r\nsubscribe\r\n$6\r\nfanout\r\n:1\r\n';
    if (/^(incr|del|expire|publish|eval|evalsha)$/i.test(name)) return ':1\r\n';
    return '+OK\r\n';
  }
}
