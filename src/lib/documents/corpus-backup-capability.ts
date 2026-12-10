import {queryPostgres,type PostgresQueryClient} from '../postgres/client';
import {CORPUS_BACKUP_FUNCTIONS,CORPUS_BACKUP_ALL_PRIVATE_HELPERS,CORPUS_BACKUP_CAPABILITY_SQL} from './corpus-backup-capability-sql.mjs';

export async function assertCorpusBackupPostgresCapability(client:PostgresQueryClient):Promise<void>{
 const result=await queryPostgres<{ready:boolean}>(client,CORPUS_BACKUP_CAPABILITY_SQL,
  [null,CORPUS_BACKUP_FUNCTIONS.map(s=>'public.'+s),CORPUS_BACKUP_ALL_PRIVATE_HELPERS.map(s=>'public.'+s)],
  'check private corpus backup capability');
 if(result.rows.length!==1||result.rows[0]?.ready!==true)throw new Error('Private corpus backup database capability is unavailable or insufficiently isolated.');
}
