import { DatabaseSync } from "node:sqlite";
export class TestSql {
  db = new DatabaseSync(":memory:");
  exec<T>(sql: string, ...params: unknown[]): Iterable<T> {
    const s = this.db.prepare(sql);
    if (/^\s*(SELECT|WITH|PRAGMA)/i.test(sql))
      return s.all(...(params as never[])) as T[];
    s.run(...(params as never[]));
    return [];
  }
  private transactionDepth = 0;
  transaction<T>(fn: () => T): T {
    // Match DurableObjectStorage.transactionSync: nested calls use savepoints.
    const savepoint = `test_sql_${this.transactionDepth++}`;
    this.db.exec(`SAVEPOINT ${savepoint}`);
    try {
      const r = fn();
      this.db.exec(`RELEASE ${savepoint}`);
      return r;
    } catch (e) {
      this.db.exec(`ROLLBACK TO ${savepoint}`);
      this.db.exec(`RELEASE ${savepoint}`);
      throw e;
    } finally {
      this.transactionDepth--;
    }
  }
}
