import {queryPostgres,type PostgresQueryClient} from '../postgres/client';
import {CORPUS_TRUSTED_SEAL_FUNCTIONS,CORPUS_TRUSTED_SEAL_ALL_PRIVATE_HELPERS,CORPUS_TRUSTED_SEAL_CAPABILITY_SQL} from './corpus-trusted-seal-capability-sql.mjs';

export async function assertCorpusTrustedSealCoordinatorPostgresCapability(client:PostgresQueryClient):Promise<void>{
 const result=await queryPostgres<{ready:boolean}>(client,CORPUS_TRUSTED_SEAL_CAPABILITY_SQL,
  [null,CORPUS_TRUSTED_SEAL_FUNCTIONS.map(s=>'public.'+s),CORPUS_TRUSTED_SEAL_ALL_PRIVATE_HELPERS.map(s=>'public.'+s)],
  'check private corpus seal coordinator capability');
 if(result.rows.length!==1||result.rows[0]?.ready!==true)throw new Error('Private corpus seal database capability is unavailable or insufficiently isolated.');
}
