import { Pool } from 'pg';

/** Creates a bounded PostgreSQL connection pool for the API service. */
export function createPool(databaseUrl: string): Pool {
  return new Pool({
    connectionString: databaseUrl,
    max: 20,
    idleTimeoutMillis: 30000,
  });
}
