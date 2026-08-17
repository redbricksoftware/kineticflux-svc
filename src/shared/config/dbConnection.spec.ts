import { buildPgConnection } from './dbConnection.js';

/**
 * Proves the extraction out of app.module.ts is byte-faithful: both roles
 * must resolve to EXACTLY the same values the four inline TypeOrmModule.forRoot
 * blocks computed before this helper existed.
 */
describe('buildPgConnection', () => {
  const ORIGINAL_ENV = process.env;

  beforeEach(() => {
    // Fresh copy per test so DB_* / DB_READ_* deletions in one test don't leak.
    process.env = { ...ORIGINAL_ENV };
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  describe('when only the base DB_* vars are set (no DB_READ_*)', () => {
    beforeEach(() => {
      process.env.DB_HOST = 'writer.example.com';
      process.env.DB_PORT = '5433';
      process.env.DB_USER = 'kf_writer';
      process.env.DB_PASSWORD = 'writer-secret';
      process.env.DB_NAME = 'kf_db';
      delete process.env.DB_READ_HOST;
      delete process.env.DB_READ_PORT;
      delete process.env.DB_READ_USER;
      delete process.env.DB_READ_PASSWORD;
      delete process.env.DB_READ_NAME;
    });

    it('primary resolves from the base vars', () => {
      expect(buildPgConnection('primary')).toEqual({
        host: 'writer.example.com',
        port: 5433,
        username: 'kf_writer',
        password: 'writer-secret',
        database: 'kf_db',
      });
    });

    it('read falls back to the base vars (single-DB deployment)', () => {
      expect(buildPgConnection('read')).toEqual({
        host: 'writer.example.com',
        port: 5433,
        username: 'kf_writer',
        password: 'writer-secret',
        database: 'kf_db',
      });
    });
  });

  describe('when DB_READ_* is also set', () => {
    beforeEach(() => {
      process.env.DB_HOST = 'writer.example.com';
      process.env.DB_PORT = '5433';
      process.env.DB_USER = 'kf_writer';
      process.env.DB_PASSWORD = 'writer-secret';
      process.env.DB_NAME = 'kf_db';
      process.env.DB_READ_HOST = 'replica.example.com';
      process.env.DB_READ_PORT = '5434';
      process.env.DB_READ_USER = 'kf_reader';
      process.env.DB_READ_PASSWORD = 'reader-secret';
      process.env.DB_READ_NAME = 'kf_db_read';
    });

    it('read uses the read-specific vars', () => {
      expect(buildPgConnection('read')).toEqual({
        host: 'replica.example.com',
        port: 5434,
        username: 'kf_reader',
        password: 'reader-secret',
        database: 'kf_db_read',
      });
    });

    it('primary is unaffected by DB_READ_* being set', () => {
      expect(buildPgConnection('primary')).toEqual({
        host: 'writer.example.com',
        port: 5433,
        username: 'kf_writer',
        password: 'writer-secret',
        database: 'kf_db',
      });
    });
  });

  describe('when nothing is set', () => {
    beforeEach(() => {
      delete process.env.DB_HOST;
      delete process.env.DB_PORT;
      delete process.env.DB_USER;
      delete process.env.DB_PASSWORD;
      delete process.env.DB_NAME;
      delete process.env.DB_READ_HOST;
      delete process.env.DB_READ_PORT;
      delete process.env.DB_READ_USER;
      delete process.env.DB_READ_PASSWORD;
      delete process.env.DB_READ_NAME;
    });

    it('primary falls back to the dev defaults', () => {
      expect(buildPgConnection('primary')).toEqual({
        host: 'localhost',
        port: 5432,
        username: 'postgres',
        password: 'postgres',
        database: 'kineticflux',
      });
    });

    it('read falls back to the same dev defaults', () => {
      expect(buildPgConnection('read')).toEqual({
        host: 'localhost',
        port: 5432,
        username: 'postgres',
        password: 'postgres',
        database: 'kineticflux',
      });
    });
  });
});
