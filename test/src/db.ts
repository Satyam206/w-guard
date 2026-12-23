// The only database surface the guard depends on. SQL uses $1, $2 placeholders.
export interface QueryResult<T> {
  rows: T[];
  rowCount: number; // rows affected for INSERT/UPDATE, rows returned for SELECT
}

export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
  exec(sql: string): Promise<void>; // multi-statement, no params (migrations)
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>; // commit on return, rollback on throw
}
