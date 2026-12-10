import {CORPUS_CANDIDATE_ALL_PRIVATE_HELPERS,CORPUS_CANDIDATE_CAPABILITY_SQL} from './corpus-candidate-capability-sql.mjs';
import {CORPUS_BACKUP_PRIVATE_HELPERS,CORPUS_BACKUP_PRIVATE_TABLES} from './corpus-backup-protocol-sql.mjs';
export {CORPUS_BACKUP_FUNCTIONS} from './corpus-backup-protocol-sql.mjs';
export const CORPUS_BACKUP_ALL_PRIVATE_HELPERS=Object.freeze([...new Set([...CORPUS_CANDIDATE_ALL_PRIVATE_HELPERS,...CORPUS_BACKUP_PRIVATE_HELPERS])]);
export const CORPUS_BACKUP_CAPABILITY_SQL=`
with backup_admission as (${CORPUS_CANDIDATE_CAPABILITY_SQL})
select backup_admission.ready
 ${CORPUS_BACKUP_PRIVATE_TABLES.map(name=>"and pg_catalog.to_regclass('public."+name+"') is not null").join('\n ')}
 as ready from backup_admission`;
