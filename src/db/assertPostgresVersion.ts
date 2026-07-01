import type { DataSource } from 'typeorm';

const MIN_VERSION_NUM = 180000;

export async function assertPostgresVersion(ds: DataSource): Promise<void> {
  const rows = await ds.query<Array<{ server_version_num: string }>>(`SHOW server_version_num`);
  const raw = rows[0]?.server_version_num;
  if (!raw) {
    throw new Error('Could not determine PostgreSQL version (server_version_num not returned).');
  }
  const num = Number(raw);
  if (Number.isNaN(num) || num < MIN_VERSION_NUM) {
    throw new Error(
      `PostgreSQL 18+ required (got server_version_num=${raw}). Start one on localhost:5432, e.g. \`docker run -d --name postgresdb -p 5432:5432 -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=kineticflux postgres:18\`.`,
    );
  }
}
