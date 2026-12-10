import {queryPostgres,type PostgresQueryClient} from '../postgres/client';
import {CORPUS_FILTERED_READER_FUNCTIONS,CORPUS_FILTERED_READER_ALL_PRIVATE_HELPERS,CORPUS_FILTERED_READER_CAPABILITY_SQL} from './corpus-filtered-reader-capability-sql.mjs';

export async function assertCorpusFilteredReaderPostgresCapability(client:PostgresQueryClient):Promise<void>{
 const result=await queryPostgres<{ready:boolean}>(client,CORPUS_FILTERED_READER_CAPABILITY_SQL,
  [null,CORPUS_FILTERED_READER_FUNCTIONS.map(s=>'public.'+s),CORPUS_FILTERED_READER_ALL_PRIVATE_HELPERS.map(s=>'public.'+s)],
  'check private corpus filtered reader capability');
 if(result.rows.length!==1||result.rows[0]?.ready!==true)throw new Error('Private corpus filtered reader database capability is unavailable or insufficiently isolated.');
}
