import type pg from 'pg';
import type { DB, TransactionClient } from '../db/index.js';

/**
 * Replace the database segment of a PostgreSQL connection URL so an
 * integration test suite can connect to an isolated scratch database.
 */
export function urlForDb(url: string, dbName: string): string {
  return url.replace(/\/[^/]*$/, `/${dbName}`);
}

/**
 * Wrap a `pg.Pool` in the minimal `DB` contract (`query` + `transaction`)
 * expected by server services and routers in PostgreSQL integration tests.
 */
export function makeDb(pool: pg.Pool): DB {
  return {
    query: (text: string, params?: unknown[]) => pool.query(text, params),
    transaction: async <T>(fn: (client: TransactionClient) => Promise<T>): Promise<T> => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
  } as unknown as DB;
}
