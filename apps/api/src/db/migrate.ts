import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Pool } from 'pg';

const DEFAULT_MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../migrations',
);

const MIGRATION_ADVISORY_LOCK_KEY = 839201445;

const ENSURE_MIGRATIONS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    filename TEXT PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
`;

/** Returns `.sql` migration filenames sorted in deterministic lexicographical order. */
export async function listMigrationFiles(
  migrationsDir: string = DEFAULT_MIGRATIONS_DIR,
): Promise<string[]> {
  const entries = await readdir(migrationsDir);
  return entries.filter((entry) => entry.endsWith('.sql')).sort();
}

/** Applies any pending `.sql` migrations inside a transaction per file under an advisory lock. */
export async function runMigrations(
  pool: Pool,
  migrationsDir: string = DEFAULT_MIGRATIONS_DIR,
): Promise<string[]> {
  const files = await listMigrationFiles(migrationsDir);
  const client = await pool.connect();

  try {
    await client.query(`SELECT pg_advisory_lock(${MIGRATION_ADVISORY_LOCK_KEY})`);
    try {
      await client.query(ENSURE_MIGRATIONS_TABLE_SQL);
      const { rows } = await client.query<{ filename: string }>(
        'SELECT filename FROM schema_migrations',
      );
      const applied = new Set(rows.map((row) => row.filename));
      const newlyApplied: string[] = [];

      for (const filename of files) {
        if (applied.has(filename)) {
          continue;
        }

        const sql = await readFile(path.join(migrationsDir, filename), 'utf8');
        await client.query('BEGIN');
        try {
          await client.query(sql);
          await client.query(
            'INSERT INTO schema_migrations (filename) VALUES ($1) ON CONFLICT (filename) DO NOTHING',
            [filename],
          );
          await client.query('COMMIT');
          newlyApplied.push(filename);
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        }
      }

      return newlyApplied;
    } finally {
      await client.query(`SELECT pg_advisory_unlock(${MIGRATION_ADVISORY_LOCK_KEY})`);
    }
  } finally {
    client.release();
  }
}

async function main(): Promise<void> {
  const { loadEnv } = await import('../config/env.js');
  const { createPool } = await import('./pool.js');
  const env = loadEnv();
  const pool = createPool(env.DATABASE_URL);

  try {
    const applied = await runMigrations(pool);
    console.log(
      applied.length === 0
        ? 'No pending migrations.'
        : `Applied migrations: ${applied.join(', ')}`,
    );
  } finally {
    await pool.end();
  }
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  main().catch((error: unknown) => {
    console.error('Migration failed:', error);
    process.exitCode = 1;
  });
}
