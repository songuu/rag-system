import { queryPostgres, type PostgresQueryClient } from '../postgres/client';
import { CORPUS_BUILD_FUNCTIONS, CORPUS_BUILD_PRIVATE_HELPERS, CORPUS_BUILD_OPERATOR_CAPABILITY_SQL } from './corpus-build-capability-sql.mjs';

/** Private snapshot operators hold no provider, authentication or raw-source rights. */
export async function assertCorpusBuildOperatorPostgresCapability(client: PostgresQueryClient): Promise<void> {
  const result = await queryPostgres<{ ready: boolean }>(
    client,
    CORPUS_BUILD_OPERATOR_CAPABILITY_SQL,
    [null, CORPUS_BUILD_FUNCTIONS.map(signature => 'public.' + signature),
      CORPUS_BUILD_PRIVATE_HELPERS.map(signature => 'public.' + signature)],
    'check private corpus build operator capability'
  );
  if (result.rows.length !== 1 || result.rows[0]?.ready !== true) {
    throw new Error('Private corpus build database capability is unavailable or insufficiently isolated.');
  }
}
