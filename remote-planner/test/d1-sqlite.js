import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

class SqliteD1PreparedStatement {
  constructor(sqlite, sql, params = []) {
    this.sqlite = sqlite;
    this.sql = sql;
    this.params = params;
  }

  bind(...params) {
    return new SqliteD1PreparedStatement(this.sqlite, this.sql, params);
  }

  _runSync() {
    const stmt = this.sqlite.prepare(this.sql);
    const trimmed = this.sql.trim().toUpperCase();
    if (trimmed.startsWith('SELECT') || trimmed.startsWith('PRAGMA') || trimmed.startsWith('WITH')) {
      const results = stmt.all(...this.params);
      return { success: true, results, meta: { changes: 0 } };
    }
    const info = stmt.run(...this.params);
    return {
      success: true,
      results: [],
      meta: { changes: Number(info.changes || 0), last_row_id: Number(info.lastInsertRowid || 0) },
    };
  }

  async first(columnName = null) {
    const stmt = this.sqlite.prepare(this.sql);
    const row = stmt.get(...this.params);
    if (!row) return null;
    if (columnName) return row[columnName] ?? null;
    return { ...row };
  }

  async all() {
    const stmt = this.sqlite.prepare(this.sql);
    const rows = stmt.all(...this.params).map((r) => ({ ...r }));
    return { success: true, results: rows, meta: { changes: 0 } };
  }

  async run() {
    return this._runSync();
  }
}

export class SqliteD1Database {
  constructor(migrationSqlPath = null) {
    this.sqlite = new DatabaseSync(':memory:');
    this.sqlite.exec('PRAGMA foreign_keys = ON;');
    if (migrationSqlPath) {
      const sql = fs.readFileSync(migrationSqlPath, 'utf8');
      this.sqlite.exec(sql);
    }
  }

  prepare(sql) {
    return new SqliteD1PreparedStatement(this.sqlite, sql);
  }

  async batch(statements) {
    this.sqlite.exec('BEGIN IMMEDIATE');
    try {
      const results = [];
      for (const stmt of statements) {
        results.push(stmt._runSync());
      }
      this.sqlite.exec('COMMIT');
      return results;
    } catch (err) {
      this.sqlite.exec('ROLLBACK');
      throw err;
    }
  }

  close() {
    this.sqlite.close();
  }
}
