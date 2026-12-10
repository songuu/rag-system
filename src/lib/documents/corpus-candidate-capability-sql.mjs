import {CORPUS_ROOT_ALL_PRIVATE_HELPERS,CORPUS_ROOT_CAPABILITY_SQL} from './corpus-root-capability-sql.mjs';
import {CORPUS_CANDIDATE_PRIVATE_HELPERS,CORPUS_CANDIDATE_PRIVATE_TABLES} from './corpus-candidate-protocol-sql.mjs';
export {CORPUS_CANDIDATE_READER_FUNCTIONS} from './corpus-candidate-protocol-sql.mjs';
export const CORPUS_CANDIDATE_ALL_PRIVATE_HELPERS=Object.freeze([...new Set([...CORPUS_ROOT_ALL_PRIVATE_HELPERS,...CORPUS_CANDIDATE_PRIVATE_HELPERS])]);
// Reuse the closed role checks; the candidate profile additionally requires its own pin table.
export const CORPUS_CANDIDATE_CAPABILITY_SQL=`
with candidate_admission as (${CORPUS_ROOT_CAPABILITY_SQL})
select candidate_admission.ready
 ${CORPUS_CANDIDATE_PRIVATE_TABLES.map(name=>"and pg_catalog.to_regclass('public."+name+"') is not null").join('\n ')}
 as ready from candidate_admission`;
