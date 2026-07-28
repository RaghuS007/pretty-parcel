// D1Database-shaped adapter over mysql2, for running server/index.ts's
// fetch(req, env) handler against MySQL instead of Cloudflare D1.
//
// Uses pool.query() (client-side parameter interpolation) rather than
// pool.execute() (server-side prepared statements): mysql2's prepared-
// statement protocol has known issues binding LIMIT/OFFSET parameters on
// some MySQL/MariaDB versions, which listProducts() relies on.
import mysql from "mysql2/promise";
import type { Db, DbStatement, DbAllResult, DbRunResult } from "./lib";

class MysqlStatement implements DbStatement {
  constructor(
    private pool: mysql.Pool,
    private sql: string,
    private params: any[] = []
  ) {}

  bind(...values: any[]): DbStatement {
    return new MysqlStatement(this.pool, this.sql, values);
  }

  async all<T>(): Promise<DbAllResult<T>> {
    const [rows] = await this.pool.query(this.sql, this.params);
    return { results: rows as T[] };
  }

  async first<T>(): Promise<T | null> {
    const [rows] = await this.pool.query(this.sql, this.params);
    const list = rows as T[];
    return list[0] ?? null;
  }

  async run(): Promise<DbRunResult> {
    const [result] = await this.pool.query(this.sql, this.params);
    const header = result as mysql.ResultSetHeader;
    return { meta: { changes: header.affectedRows ?? 0 } };
  }

  /** Internal accessor used by MysqlDb.batch() to run this statement on a transaction connection. */
  get _sqlAndParams(): { sql: string; params: any[] } {
    return { sql: this.sql, params: this.params };
  }
}

export class MysqlDb implements Db {
  private pool: mysql.Pool;

  constructor(options: mysql.PoolOptions) {
    // FOUND_ROWS makes .affectedRows report rows matched by the WHERE clause
    // (D1/SQLite .changes semantics), not just rows actually changed. Without
    // it, an idempotent UPDATE (e.g. setting a status to its current value)
    // reports affectedRows=0 and callers that treat 0 as "not found" 404
    // incorrectly. Safe for createOrder()'s guarded stock decrement: that
    // WHERE clause only matches rows it also changes, so affectedRows is 1
    // when it matches and 0 when it doesn't, under either semantics.
    this.pool = mysql.createPool({ ...options, flags: ["FOUND_ROWS"] });
  }

  prepare(sql: string): DbStatement {
    return new MysqlStatement(this.pool, sql, []);
  }

  // Runs all statements on one connection inside a transaction. Matches D1's
  // batch() semantics: rolls back only if a statement throws — a guarded
  // UPDATE that matches zero rows does NOT throw, it just reports
  // meta.changes = 0, and the batch still commits. createOrder()'s stock-race
  // compensation logic in server/index.ts depends on this exact behavior.
  async batch(statements: DbStatement[]): Promise<DbRunResult[]> {
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      const results: DbRunResult[] = [];
      for (const stmt of statements) {
        const { sql, params } = (stmt as MysqlStatement)._sqlAndParams;
        const [result] = await conn.query(sql, params);
        const header = result as mysql.ResultSetHeader;
        results.push({ meta: { changes: header.affectedRows ?? 0 } });
      }
      await conn.commit();
      return results;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }
}
