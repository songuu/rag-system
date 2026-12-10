import {queryPostgres,type PostgresQueryClient} from '../postgres/client';
import {CORPUS_QUERY_READER_FUNCTIONS,CORPUS_QUERY_READER_ALL_PRIVATE_HELPERS,CORPUS_QUERY_READER_CAPABILITY_SQL} from './corpus-query-reader-capability-sql.mjs';

export async function assertCorpusQueryReaderPostgresCapability(client:PostgresQueryClient):Promise<void>{
 const result=await queryPostgres<{ready:boolean}>(client,CORPUS_QUERY_READER_CAPABILITY_SQL,
  [null,CORPUS_QUERY_READER_FUNCTIONS.map(s=>'public.'+s),CORPUS_QUERY_READER_ALL_PRIVATE_HELPERS.map(s=>'public.'+s)],
  'check private corpus query reader capability');
 if(result.rows.length!==1||result.rows[0]?.ready!==true)throw new Error('Private corpus query reader database capability is unavailable or insufficiently isolated.');
}
