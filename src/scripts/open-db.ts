import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { runMigrations } from '../server/db/migrations.js';

export function openConfiguredDatabase(options: { quiet?: boolean } = {}): Database.Database {
  const databasePath = process.env.DATABASE_PATH || './data/openenvelope.db';
  const db = Database(databasePath);
  runMigrations(db, options);
  return db;
}

/** Runs against a copy of the database, which is then thrown away. */
export async function onCopy<T>(path: string, work: (db: Database.Database, folder: string) => T | Promise<T>): Promise<T> {
  const folder = mkdtempSync(join(tmpdir(), 'oe-copy-'));
  try {
    const source = new Database(path, { readonly: true });
    const copy = join(folder, 'copy.db');
    await source.backup(copy).catch(() => copyFileSync(path, copy));
    source.close();
    const db = new Database(copy);
    try {
      runMigrations(db, { quiet: true });
      return await work(db, folder);
    } finally {
      db.close();
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
