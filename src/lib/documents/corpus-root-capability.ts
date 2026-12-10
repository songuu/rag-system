import {queryPostgres,type PostgresQueryClient} from '../postgres/client';
import {CORPUS_ROOT_PUBLISHER_FUNCTIONS,CORPUS_SHARED_READER_FUNCTIONS,CORPUS_ROOT_ALL_PRIVATE_HELPERS,CORPUS_ROOT_CAPABILITY_SQL} from './corpus-root-capability-sql.mjs';

async function assertCapability(client:PostgresQueryClient,functions:readonly string[],label:string):Promise<void>{
 const result=await queryPostgres<{ready:boolean}>(client,CORPUS_ROOT_CAPABILITY_SQL,
  [null,functions.map(s=>'public.'+s),CORPUS_ROOT_ALL_PRIVATE_HELPERS.map(s=>'public.'+s)],'check private corpus '+label+' capability');
 if(result.rows.length!==1||result.rows[0]?.ready!==true)throw new Error('Private corpus '+label+' database capability is unavailable or insufficiently isolated.');
}
export function assertCorpusRootPublisherPostgresCapability(client:PostgresQueryClient):Promise<void>{return assertCapability(client,CORPUS_ROOT_PUBLISHER_FUNCTIONS,'root publisher');}
export function assertCorpusSharedReaderPostgresCapability(client:PostgresQueryClient):Promise<void>{return assertCapability(client,CORPUS_SHARED_READER_FUNCTIONS,'shared reader');}
