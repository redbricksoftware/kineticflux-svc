import net from 'node:net';
import type { AddressInfo } from 'node:net';

export interface FreezeProxy {
  port: number;
  /** Connections open now stay open and never carry another byte. New ones work. */
  freezeOpenConnections: () => void;
  close: () => Promise<void>;
}

/**
 * TCP proxy that can lose its open connections the way a dropped NAT entry or a
 * failed-over host does: no FIN, no RST, no answer.
 */
export async function startFreezeProxy(targetHost: string, targetPort: number): Promise<FreezeProxy> {
  let generation = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    const born = generation;
    const upstream = net.connect(targetPort, targetHost);
    client.on('data', (d) => born === generation && upstream.write(d));
    upstream.on('data', (d) => born === generation && client.write(d));
    for (const s of [client, upstream]) {
      sockets.add(s);
      s.on('error', () => undefined);
      s.on('close', () => {
        sockets.delete(s);
        client.destroy();
        upstream.destroy();
      });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    freezeOpenConnections: () => void generation++,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
