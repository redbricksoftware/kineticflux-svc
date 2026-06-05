import { DataSource } from 'typeorm';
import { ConnectionPoolProbe } from './connectionPool.probe.js';

function makeDs(totalCount: number, idleCount: number, waitingCount: number): DataSource {
  return {
    driver: {
      master: { totalCount, idleCount, waitingCount },
    },
  } as unknown as DataSource;
}

describe('ConnectionPoolProbe', () => {
  it('returns up with pool stats when utilization is normal', async () => {
    const writerDs = makeDs(10, 8, 0); // 20% utilized
    const readDs = makeDs(10, 9, 0); // 10% utilized
    const probe = new ConnectionPoolProbe(writerDs, readDs);
    const result = await probe.probe();
    expect(result.status).toBe('up');
    expect(result.detail).toEqual({
      writer: { active: 2, idle: 8, total: 10, waiting: 0 },
      read: { active: 1, idle: 9, total: 10, waiting: 0 },
    });
    expect(result.errorSummary).toBeUndefined();
  });

  it('returns down with errorSummary when writer pool has waiting connections', async () => {
    const writerDs = makeDs(5, 0, 2); // fully utilized, 2 waiting
    const readDs = makeDs(5, 3, 0); // 40% utilized, none waiting
    const probe = new ConnectionPoolProbe(writerDs, readDs);
    const result = await probe.probe();
    expect(result.status).toBe('down');
    expect(result.errorSummary).toMatch(/writer waiting=2/);
    expect(result.detail).toBeDefined();
  });

  it('returns down with errorSummary when read pool has waiting connections', async () => {
    const writerDs = makeDs(5, 3, 0); // 40% utilized, none waiting
    const readDs = makeDs(5, 0, 1); // fully utilized, 1 waiting
    const probe = new ConnectionPoolProbe(writerDs, readDs);
    const result = await probe.probe();
    expect(result.status).toBe('down');
    expect(result.errorSummary).toMatch(/read waiting=1/);
  });

  it('returns up when pools are fully utilized but no connections are waiting', async () => {
    const writerDs = makeDs(5, 0, 0); // 100% utilized, none waiting
    const readDs = makeDs(5, 0, 0); // 100% utilized, none waiting
    const probe = new ConnectionPoolProbe(writerDs, readDs);
    const result = await probe.probe();
    expect(result.status).toBe('up');
    expect(result.errorSummary).toBeUndefined();
  });

  it('returns unknown when pool object is not accessible', async () => {
    const writerDs = { driver: {} } as unknown as DataSource;
    const readDs = { driver: {} } as unknown as DataSource;
    const probe = new ConnectionPoolProbe(writerDs, readDs);
    const result = await probe.probe();
    expect(result.status).toBe('unknown');
    expect(result.errorSummary).toMatch(/not yet initialized/);
  });

  it('returns unknown when an unexpected error is thrown', async () => {
    const writerDs = {
      get driver() {
        throw new Error('driver exploded');
      },
    } as unknown as DataSource;
    const readDs = makeDs(10, 9, 0);
    const probe = new ConnectionPoolProbe(writerDs, readDs);
    const result = await probe.probe();
    expect(result.status).toBe('unknown');
    expect(result.errorSummary).toBe('driver exploded');
  });

  it('reports stats for both writer and read pools independently', async () => {
    const writerDs = makeDs(20, 15, 0); // 25% utilized, no waiting
    const readDs = makeDs(5, 2, 0); // 60% utilized, no waiting
    const probe = new ConnectionPoolProbe(writerDs, readDs);
    const result = await probe.probe();
    expect(result.status).toBe('up');
    const detail = result.detail as { writer: { total: number; waiting: number }; read: { total: number } };
    expect(detail.writer.total).toBe(20);
    expect(detail.read.total).toBe(5);
    expect(detail.writer.waiting).toBe(0);
  });
});
