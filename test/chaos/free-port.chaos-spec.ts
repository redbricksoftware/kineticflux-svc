import { GenericContainer, getContainerRuntimeClient } from 'testcontainers';
import { REDIS_IMAGE, reserveFreePort, startChaosRedis, startOnFreePort } from './helpers/chaosInfra.js';

describe('chaos: a port that something took first', () => {
  it('leaves no container behind when it takes another', async () => {
    const other = await startChaosRedis();
    const label = { 'kf.chaos.free-port': String(process.pid) };
    const ports = [other.hostPort, await reserveFreePort()];
    try {
      const [started, port] = await startOnFreePort(
        (host) => new GenericContainer(REDIS_IMAGE).withExposedPorts({ container: 6379, host }).withLabels(label),
        () => Promise.resolve(ports.shift()!),
      );
      try {
        expect(port).not.toBe(other.hostPort);
        const { container } = await getContainerRuntimeClient();
        const mine = await container.dockerode.listContainers({ all: true, filters: { label: [`kf.chaos.free-port=${process.pid}`] } });
        expect(mine.map(({ Id }) => Id)).toEqual([started.getId()]);
      } finally {
        await started.stop();
      }
    } finally {
      await other.stop();
    }
  });
});
