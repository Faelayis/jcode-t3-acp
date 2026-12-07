import fs from "node:fs";
import { createRequire } from "node:module";

const _require = createRequire(import.meta.url);

interface SqliteRunner {
  all(): unknown[];
}

interface SqliteDatabaseLike {
  query?(sql: string): SqliteRunner;
  prepare?(sql: string): SqliteRunner;
  close(): void;
}

/**
 * Run a readonly SQLite query using `bun:sqlite` under Bun or `node:sqlite` under Node 22.5+.
 * Returns [] if the DB is missing or SQLite is unavailable.
 */
export function querySqliteReadonly<T extends Record<string, unknown>>(
  dbPath: string,
  sql: string
): T[] {
  if (!fs.existsSync(dbPath)) return [];
  try {
    if (process.versions.bun) {
      const mod = _require("bun:sqlite") as {
        Database: new (path: string, opts: { readonly: boolean }) => SqliteDatabaseLike;
      };
      const db = new mod.Database(dbPath, { readonly: true });
      try {
        return (db.query?.(sql).all() ?? []) as T[];
      } finally {
        db.close();
      }
    }
    const mod = _require("node:sqlite") as {
      DatabaseSync: new (path: string, opts: { readOnly: boolean }) => SqliteDatabaseLike;
    };
    const db = new mod.DatabaseSync(dbPath, { readOnly: true });
    try {
      return (db.prepare?.(sql).all() ?? []) as T[];
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}
