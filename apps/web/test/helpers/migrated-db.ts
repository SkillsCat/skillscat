import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';

export function createMigratedDb() {
  const sqlite = new DatabaseSync(':memory:');
  const directory = new URL('../../migrations/', import.meta.url);
  for (const name of readdirSync(directory).filter((name) => name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(name, directory), 'utf8'));
  }
  return wrapSqliteD1(sqlite);
}

export function wrapSqliteD1(sqlite: DatabaseSync) {
  const batches: number[] = [];
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  function prepare(sql: string) {
    const record = { sql, params: [] as unknown[] };
    queries.push(record);
    // D1 permits several independently bound copies in the same batch.
    function bound(params: unknown[]) {
      return {
        bind(...values: unknown[]) {
          record.params = values;
          return bound(values);
        },
        async first<T>() { return (sqlite.prepare(sql).get(...params) as T) ?? null; },
        async all<T>() { return { results: sqlite.prepare(sql).all(...params) as T[], success: true, meta: {} }; },
        async raw() {
          const statement = sqlite.prepare(sql);
          statement.setReturnArrays(true);
          return statement.all(...params);
        },
        async run() { const result = sqlite.prepare(sql).run(...params); return { success: true, results: [], meta: { changes: Number(result.changes) } }; },
      };
    }
    return bound([]);
  }
  const db = { prepare, async batch(statements: Array<ReturnType<typeof prepare>>) {
    batches.push(statements.length);
    sqlite.exec('BEGIN');
    try { const results = await Promise.all(statements.map((statement) => statement.run())); sqlite.exec('COMMIT'); return results; }
    catch (error) { sqlite.exec('ROLLBACK'); throw error; }
  } } as unknown as D1Database;
  return { sqlite, db, queries, batches };
}

export function createMemoryKv() {
  const values = new Map<string, string>();
  const kv = {
    async get(key: string, type?: string) {
      const value = values.get(key) ?? null;
      return type === 'json' && value !== null ? JSON.parse(value) : value;
    },
    async put(key: string, value: string) { values.set(key, value); },
    async delete(key: string) { values.delete(key); },
  } as unknown as KVNamespace;
  return { kv, values };
}
