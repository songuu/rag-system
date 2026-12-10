import {queryPostgres,type PostgresQueryClient} from '../postgres/client';
import {CORPUS_CANDIDATE_READER_FUNCTIONS,CORPUS_CANDIDATE_ALL_PRIVATE_HELPERS,CORPUS_CANDIDATE_CAPABILITY_SQL} from './corpus-candidate-capability-sql.mjs';

export async function assertCorpusCandidateReaderPostgresCapability(client:PostgresQueryClient):Promise<void>{
 const result=await queryPostgres<{ready:boolean}>(client,CORPUS_CANDIDATE_CAPABILITY_SQL,
  [null,CORPUS_CANDIDATE_READER_FUNCTIONS.map(signature=>'public.'+signature),CORPUS_CANDIDATE_ALL_PRIVATE_HELPERS.map(signature=>'public.'+signature)],
  'check private corpus candidate reader capability');
 if(result.rows.length!==1||result.rows[0]?.ready!==true)throw new Error('Private corpus candidate reader database capability is unavailable or insufficiently isolated.');
}
