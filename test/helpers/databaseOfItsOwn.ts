import pg from 'pg';
import { migrateDatabase } from './migrateDatabase.js';

/** For a test about the whole database: an empty, migrated one, used by everything in this file from now on. */
export async function databaseOfItsOwn(suffix: string): Promise<{ drop: () => Promise<void> }> {
  const before = { DB_NAME: process.env.DB_NAME, DB_READ_NAME: process.env.DB_READ_NAME };
  const name = `${before.DB_NAME!.replace(/_test.*$/, '')}_${suffix}_test`;
  const admin = async (sql: string): Promise<void> => {
    const client = new pg.Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.DB_USER ?? 'postgres', password: process.env.DB_PASSWORD ?? 'postgres', database: 'postgres' });
    await client.connect();
    try {
      await client.query(sql);
    } finally {
      await client.end();
    }
  };
  await admin(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin(`CREATE DATABASE "${name}"`);
  process.env.DB_NAME = process.env.DB_READ_NAME = name;
  await migrateDatabase({ DB_NAME: name });
  return {
    drop: async () => {
      Object.assign(process.env, before);
      await admin(`DROP DATABASE "${name}" WITH (FORCE)`);
    },
  };
}
