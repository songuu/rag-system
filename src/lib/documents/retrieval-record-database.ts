import {performance} from 'node:perf_hooks';
import {Client, type ClientConfig} from 'pg';
import {buildPostgresPoolConfig, type PostgresQueryClient, type PostgresQueryResult} from '../postgres/client';
import {getPostgresRuntimeConfig} from '../postgres/env';
import {RagSecurityError} from '../security/request-context';
import {requireRetrievalRecordProfile, RETRIEVAL_RECORD_LIMITS, RetrievalRecordError} from './retrieval-record';

export type RetrievalRecordTransactionRunner = <T>(kind: 'write' | 'read',
  work: (client: PostgresQueryClient) => Promise<T>) => Promise<T>;
export interface RetrievalRecordDatabaseConnection {
  connect(): Promise<void>;
  query<T>(text: string, values?: unknown[]): Promise<PostgresQueryResult<T>>;
  end(): Promise<void>;
  destroy(): void;
  on?(event: 'error', listener: (error: Error) => void): unknown;
}
interface DatabaseOptions {
  env?: NodeJS.ProcessEnv;
  clientFactory?: (config: ClientConfig) => RetrievalRecordDatabaseConnection;
  now?: () => number;
}

/** A dedicated connection makes timeout destructive without evicting another request's pool client. */
export function createRetrievalRecordTransactionRunner(options: DatabaseOptions = {}): RetrievalRecordTransactionRunner {
  return async (kind, work) => {
    const env = options.env ?? process.env;
    requireRetrievalRecordProfile(env);
    if (kind !== 'write' && kind !== 'read') throw new RetrievalRecordError();
    const now = options.now ?? (() => performance.now());
    const budget = kind === 'write' ? RETRIEVAL_RECORD_LIMITS.writeMs : RETRIEVAL_RECORD_LIMITS.readMs;
    const deadline = now() + budget;
    let connection: RetrievalRecordDatabaseConnection;
    try {
      const runtime = getPostgresRuntimeConfig(env);
      if (!runtime.databaseUrl) throw new RetrievalRecordError();
      const pool = buildPostgresPoolConfig(runtime);
      connection = (options.clientFactory ?? createConnection)({connectionString: runtime.databaseUrl, ssl: pool.ssl,
        connectionTimeoutMillis: RETRIEVAL_RECORD_LIMITS.connectMs, statement_timeout: budget,
        query_timeout: budget, application_name: 'rag-retrieval-records'});
    } catch { throw new RetrievalRecordError(); }
    connection.on?.('error', () => { /* Errors are returned through the active operation, without secrets in logs. */ });
    let active = true, destroyed = false;
    const remaining = (): number => {
      const value = Math.floor(deadline - now());
      if (!active || value <= 0) throw new RetrievalRecordError();
      return value;
    };
    const destroy = () => {
      active = false;
      if (destroyed) return;
      destroyed = true;
      // Synchronous transport teardown prevents a rejected deadline from leaving SQL running.
      try { connection.destroy(); } catch { /* The operation is already unavailable. */ }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { destroy(); reject(new RetrievalRecordError()); }, Math.max(1, deadline - now()));
    });
    const rawQuery = async <T>(text: string, values: unknown[] = []): Promise<PostgresQueryResult<T>> => {
      remaining();
      const result = await connection.query<T>(text, values);
      remaining();
      return result;
    };
    const boundedQuery = async <T>(text: string, values: unknown[] = []): Promise<PostgresQueryResult<T>> => {
      const left = remaining();
      await rawQuery("select set_config('statement_timeout',$1,true),set_config('lock_timeout',$2,true),set_config('idle_in_transaction_session_timeout',$1,true)",
        [String(left), String(Math.min(50, left))]);
      return rawQuery<T>(text, values);
    };
    const operation = async () => {
      let begun = false;
      try {
        remaining(); await connection.connect(); remaining();
        await rawQuery('begin isolation level read committed'); begun = true;
        const result = await work({query: boundedQuery});
        await boundedQuery('commit'); begun = false;
        // end is part of the same absolute budget, not a second cleanup allowance.
        remaining(); await connection.end(); remaining();
        active = false;
        return result;
      } catch (error) {
        if (begun && active && deadline > now()) {
          try { await rawQuery('rollback'); } catch { /* Preserve the original safe result. */ }
        }
        destroy();
        if (error instanceof RetrievalRecordError || error instanceof RagSecurityError) throw error;
        throw new RetrievalRecordError();
      }
    };
    try { return await Promise.race([operation(), expired]); }
    finally { if (timer !== undefined) clearTimeout(timer); if (active) destroy(); }
  };
}

function createConnection(config: ClientConfig): RetrievalRecordDatabaseConnection {
  const client = new Client(config);
  return {
    async connect() { await client.connect(); }, end: () => client.end(), on: (event, listener) => client.on(event, listener),
    async query<T>(text: string, values: unknown[] = []): Promise<PostgresQueryResult<T>> {
      const result = await client.query(text, values);
      return {rows: result.rows as T[], rowCount: result.rowCount};
    },
    destroy() {
      // pg.Client.end() gracefully waits on an idle socket or handshake. The owned
      // transport must close synchronously at the absolute deadline, even then.
      const owned = client as unknown as {connection?: {stream?: {destroy(): void}}};
      owned.connection?.stream?.destroy();
      void client.end().catch(() => undefined);
    },
  };
}
