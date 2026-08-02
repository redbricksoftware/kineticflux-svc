import { DataSource } from 'typeorm';
import { getMasterPool } from './pgProbeQueryTimeout.js';

describe('getMasterPool', () => {
  it('returns the pg.Pool when driver.master looks like a real pg.Pool', () => {
    const pool = { query: jest.fn() };
    const ds = { driver: { master: pool } } as unknown as DataSource;
    expect(getMasterPool(ds)).toBe(pool);
  });

  it('returns null when driver.master is absent (e.g. mid-boot)', () => {
    const ds = { driver: {} } as unknown as DataSource;
    expect(getMasterPool(ds)).toBeNull();
  });

  it('returns null when driver.master does not structurally look like a pg.Pool', () => {
    const ds = { driver: { master: { notAPool: true } } } as unknown as DataSource;
    expect(getMasterPool(ds)).toBeNull();
  });
});
