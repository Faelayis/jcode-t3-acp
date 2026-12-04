import fs from "node:fs";
import { createRequire } from "node:module";
const _require = createRequire(import.meta.url);
/**
 * Run a readonly SQLite query using `bun:sqlite` under Bun or `node:sqlite` under Node 22.5+.
 * Returns [] if the DB is missing or SQLite is unavailable.
 */
export function querySqliteReadonly(dbPath, sql) {
    if (!fs.existsSync(dbPath))
        return [];
    try {
        if (process.versions.bun) {
            const { Database } = _require("bun:sqlite");
            const db = new Database(dbPath, { readonly: true });
            try {
                return db.query(sql).all();
            }
            finally {
                db.close();
            }
        }
        const { DatabaseSync } = _require("node:sqlite");
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
            return db.prepare(sql).all();
        }
        finally {
            db.close();
        }
    }
    catch {
        return [];
    }
}
