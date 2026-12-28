import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from './pool.js';

const here = path.dirname(fileURLToPath(import.meta.url));

/** Locate the migrations/ directory both from src/ (tsx) and dist/src/ (compiled). */
async function migrationsDir(): Promise<string> {
  for (const candidate of [path.resolve(here, '../../migrations'), path.resolve(here, '../../../migrations')]) {
    try {
      await readdir(candidate);
      return candidate;
    } catch {
      /* try next */
    }
  }
  throw new Error('migrations directory not found');
}

/** Apply pending *.sql migrations in filename order, each in its own transaction. */
export async function migrate(db: Db): Promise<string[]> {
  const dir = await migrationsDir();
  const client = await db.connect();
  const applied: string[] = [];
  try {
    // Serialize concurrent migrators (e.g. several workers starting at once).
    await client.query('SELECT pg_advisory_lock(727274)');
    // The history lives in system_records. A database that has not reached migration 013 yet (new, or
    // older) keeps it in schema_migrations until that migration moves it across.
    const merged = async () => (await client.query<{ t: string | null }>("SELECT to_regclass('system_records') AS t")).rows[0]!.t !== null;
    if (!(await merged())) {
      await client.query(
        'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
      );
    }
    const history = (await merged())
      ? "SELECT key AS name FROM system_records WHERE record_type = 'migration'"
      : 'SELECT name FROM schema_migrations';
    const done = new Set((await client.query<{ name: string }>(history)).rows.map((r) => r.name));
    const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = await readFile(path.join(dir, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query(
          (await merged())
            ? "INSERT INTO system_records (record_type, key) VALUES ('migration', $1)"
            : 'INSERT INTO schema_migrations (name) VALUES ($1)',
          [file],
        );
        await client.query('COMMIT');
        applied.push(file);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`);
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(727274)').catch(() => undefined);
    client.release();
  }
  return applied;
}
